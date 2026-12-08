/**
 * IgnisDB LSM-Tree architecture port (github.com/buraksocial/IgnisDB) — engine.
 * Telegram-backed variant for OnyxBase V7 'Ignis'.
 *
 * Port of IgnisDB v2 engine.py (LSMEngine): MemTable + immutable MemTables +
 * SSTables + TieredCache + background compaction, with the disk replaced by
 * immutable Telegram documents ("segments"):
 *
 *   write path   put → local WAL append (dev crash recovery) → MemTable
 *                (SkipList) → TieredCache. When the MemTable crosses its op /
 *                byte ceiling the sync layer SEALs it: the sorted entries are
 *                encoded as an IgnisDB-format SSTable and uploaded as one
 *                immutable segment document.
 *
 *   read path    TieredCache (~0.001ms) → MemTable → immutable MemTables →
 *                segments newest-first: [firstKey,lastKey] range pruning from
 *                the manifest refs (no download), then download → SSTable
 *                bloom filter → sparse index → block scan.
 *
 *   compaction   IgnisDB's simple full-merge strategy: when segment count ≥
 *   (background)  threshold, k-way merge ALL segments (newest wins), drop
 *                TTL-expired tombstones, re-shard to the segment caps, upload,
 *                delete superseded docs.
 *
 * THE RAM CONTRACT (the reason this engine exists): every tier is byte-
 * budgeted and LRU-evictable — TieredCache (LSM_CACHE_BYTES), parsed segment
 * cache (LSM_SEGMENT_CACHE_BYTES), MemTable (sealed at LSM_MEMTABLE_MAX_OPS /
 * _BYTES). Dataset size is decoupled from memory: cold data lives in Telegram
 * (unlimited), only hot data occupies RAM. 64–128 MB total regardless of
 * whether the account holds 100 keys or 100 million.
 *
 * Documented deviations from IgnisDB engine.py:
 * - "Disk" is Telegram document storage, injected as LsmSegmentIo; mmap reads
 *   become download+parse with an LRU segment cache.
 * - IgnisDB's 16 MB MemTable would make the per-write Telegram WAL rewrite
 *   multi-MB; the MemTable ceiling is op/byte-capped (default 2000 ops / 2 MB)
 *   so a durable write stays a small-document upload.
 * - Tombstones carry an 8-byte timestamp (IgnisDB used a bare empty value) so
 *   compaction can enforce TOMBSTONE_TTL; values are [0x01][json] / [0x00][ts].
 * - Collection-level drops (deleteCollection on huge collections) use a
 *   range-drop map instead of per-key tombstone floods.
 * - The Telegram WAL (the per-write ops document) replaces nothing locally:
 *   the local binary WAL stays for dev/standalone crash recovery exactly as
 *   in IgnisDB; the remote ops doc is the serverless-durable WAL.
 */

import { SkipList } from '@/lib/lsm/memtable'
import { TieredCache } from '@/lib/lsm/cache'
import { buildSSTable, SSTable } from '@/lib/lsm/sstable'
import { WalFile, WAL_PUT, WAL_DELETE } from '@/lib/lsm/wal'
import type { RecordEntry } from '@/lib/data-store'

// ─── Configuration (env-tunable; defaults give the 64–128MB window) ─────────

const MEMTABLE_MAX_OPS = Math.max(50, Number(process.env.LSM_MEMTABLE_MAX_OPS ?? 2000))
const MEMTABLE_MAX_BYTES = Math.max(64 * 1024, Number(process.env.LSM_MEMTABLE_MAX_BYTES ?? 2 * 1024 * 1024))
const CACHE_BYTES = Math.max(256 * 1024, Number(process.env.LSM_CACHE_BYTES ?? 16 * 1024 * 1024))
const SEGMENT_CACHE_BYTES = Math.max(256 * 1024, Number(process.env.LSM_SEGMENT_CACHE_BYTES ?? 32 * 1024 * 1024))
/** IgnisDB DEFAULT_COMPACTION_THRESHOLD = 4. */
export const COMPACTION_THRESHOLD = Math.max(2, Number(process.env.LSM_COMPACTION_THRESHOLD ?? 4))
/** Segment targets (mirror the V6 chunk caps; keep segments Telegram-friendly). */
export const SEGMENT_TARGET_RECORDS = Math.max(1000, Number(process.env.LSM_SEGMENT_TARGET_RECORDS ?? 20000))
export const SEGMENT_TARGET_BYTES = Math.max(256 * 1024, Number(process.env.LSM_SEGMENT_TARGET_BYTES ?? 20 * 1024 * 1024))

// ─── Segment IO (implemented by the Telegram layer; injectable for rigs) ────

export interface LsmSegmentIo {
  /** Upload one raw (uncompressed) SSTable buffer; returns its Telegram refs. */
  uploadSegment(raw: Buffer, hint: string): Promise<{ fileId: string; messageId: number; bytes: number } | null>
  /** Download + gunzip one segment to its raw SSTable bytes. */
  downloadSegment(fileId: string): Promise<Buffer | null>
  /** Best-effort delete of a superseded segment document. */
  deleteSegment(messageId: number): Promise<boolean>
}

/** One immutable segment reference, as tracked in the V7 sync document. */
export interface SegmentRef {
  seq: number
  fileId: string
  messageId: number
  count: number
  bytes: number
  firstKey: string
  lastKey: string
}

/** The op shape shared with the V6 delta wire format (set/del + metadata). */
export interface LsmOp {
  op: 'set' | 'del'
  collection: string
  key: string
  ts: string
  userId?: string
  value?: string
  valueType?: string
  valueRef?: { fileId: string; messageId: number; bytes: number } | null
  id?: string
  createdAt?: string
}

// ─── Record ↔ bytes codecs ───────────────────────────────────────────────────

const LIVE_PREFIX = 0x01
const TOMB_PREFIX = 0x00

/**
 * Composite key: `collection\0key`. The collection charset is validated
 * (letters/digits/_/-) so it can never contain NUL — the split is
 * unambiguous and every collection's keys are byte-contiguous (prefix scans).
 */
export function compositeKey(collection: string, key: string): Buffer {
  return Buffer.from(`${collection}\u0000${key}`, 'utf8')
}

/** Inclusive end-of-prefix boundary: `collection\1` sorts after every
 * `collection\0…` composite (NUL is byte 0, SOH is byte 1). */
function compositePrefixEnd(collection: string): Buffer {
  return Buffer.from(`${collection}\u0001`, 'utf8')
}

function encodeLive(rec: RecordEntry): Buffer {
  const json = Buffer.from(
    JSON.stringify({
      id: rec.id,
      userId: rec.userId,
      collection: rec.collection,
      key: rec.key,
      value: rec.value,
      valueType: rec.valueType,
      valueRef: rec.valueRef ?? null,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    }),
    'utf8',
  )
  return Buffer.concat([Buffer.from([LIVE_PREFIX]), json])
}

/** Public codec for the migration path (seeding segments from records). */
export function encodeLiveRecord(rec: RecordEntry): Buffer {
  return encodeLive(rec)
}

function encodeTomb(ts: number): Buffer {
  const out = Buffer.allocUnsafe(9)
  out[0] = TOMB_PREFIX
  out.writeBigUInt64BE(BigInt(ts), 1)
  return out
}

type DecodedValue = { kind: 'live'; rec: RecordEntry } | { kind: 'tomb'; ts: number } | null

function decodeValue(buf: Buffer | null): DecodedValue {
  if (!buf || buf.length === 0) return null
  if (buf[0] === TOMB_PREFIX) {
    if (buf.length < 9) return { kind: 'tomb', ts: 0 }
    return { kind: 'tomb', ts: Number(buf.readBigUInt64BE(1)) }
  }
  if (buf[0] !== LIVE_PREFIX) return null
  try {
    return { kind: 'live', rec: JSON.parse(buf.subarray(1).toString('utf8')) as RecordEntry }
  } catch {
    return null
  }
}

function splitComposite(k: Buffer): { collection: string; key: string } | null {
  const s = k.toString('utf8')
  const i = s.indexOf('\u0000')
  if (i < 0) return null
  return { collection: s.slice(0, i), key: s.slice(i + 1) }
}

const msOf = (iso: string): number => {
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : 0
}

// ─── Parsed-segment cache entry (byte-accounted, LRU) ───────────────────────

interface LoadedSegment {
  sst: SSTable
  at: number
  bytes: number
}

// ─── Stats ───────────────────────────────────────────────────────────────────

export interface LsmEngineStats {
  writes: number
  deletes: number
  reads: number
  sstableReads: number
  seals: number
  compactions: number
  memtableEntries: number
  memtableBytes: number
  memtableMaxOps: number
  memtableMaxBytes: number
  sstableCount: number
  sstableTotalBytes: number
  sstableLoaded: number
  sstableLoadedBytes: number
  segmentCacheMaxBytes: number
  walSizeBytes: number
  recordCount: number
  collectionCount: number
  droppedCollections: number
  cache: { hits: number; misses: number; entries: number; bytes: number; evictions: number; maxBytes: number }
}

// ─── The engine ──────────────────────────────────────────────────────────────

export class LsmEngine {
  readonly dbUserId: string
  readonly publicUserId: string

  private memtable = new SkipList()
  /** Memtables being sealed (IgnisDB's immutables — the flush queue). */
  private immutables: SkipList[] = []
  /** Immutable segments, ascending seq (oldest first; reads go newest-first). */
  private _segments: SegmentRef[] = []
  /** Parsed SSTables by fileId, LRU-evicted by byte budget. */
  private loaded = new Map<string, LoadedSegment>()
  private loadedBytes = 0
  private readonly segmentCacheBudget: number
  private readonly cache: TieredCache
  private io: LsmSegmentIo | null = null
  private wal: WalFile | null = null

  private collectionCounts = new Map<string, number>()
  /** Earliest record createdAt per collection (UI display; sync-doc-durable). */
  private collectionCreated = new Map<string, string>()
  /** Collection-level range drops: collection → delete ISO ts. */
  private drops = new Map<string, string>()

  private nextSeq = 1
  private sealTask: Promise<SegmentRef[] | null> | null = null
  private compactTask: Promise<SegmentRef[] | null> | null = null
  /** Snapshot of the segments the in-flight compaction is merging —
   * compactConfirmed swaps EXACTLY these out (never the whole list: seals
   * that land while the compaction uploads must survive the swap). */
  private compactReplaced: SegmentRef[] = []

  private counters = {
    writes: 0,
    deletes: 0,
    reads: 0,
    sstableReads: 0,
    seals: 0,
    compactions: 0,
  }

  constructor(opts: {
    dbUserId: string
    publicUserId: string
    /** Local WAL path (dev/standalone crash recovery). Optional. */
    walPath?: string
    cacheBytes?: number
    segmentCacheBytes?: number
  }) {
    this.dbUserId = opts.dbUserId
    this.publicUserId = opts.publicUserId
    this.cache = new TieredCache(opts.cacheBytes ?? CACHE_BYTES, (key, value) => {
      const rec = value as RecordEntry | null
      if (!rec) return key.length + 64
      return key.length + Buffer.byteLength(rec.value) + rec.key.length + rec.collection.length + 128
    })
    this.segmentCacheBudget = opts.segmentCacheBytes ?? SEGMENT_CACHE_BYTES
    if (opts.walPath) {
      try {
        this.wal = new WalFile(opts.walPath)
        this.wal.open()
        this.replayLocalWal()
      } catch {
        this.wal = null
      }
    }
  }

  // ─── IO binding ──────────────────────────────────────────────────────────

  /**
   * Bind the Telegram segment IO. Re-bound on every sync/rehydrate so config
   * changes (custom chat/bot) take effect; lazy reads between syncs use the
   * last binding.
   */
  bindIo(io: LsmSegmentIo): void {
    this.io = io
  }

  // ─── Manifest reconciliation (sync-doc / rehydrate layer) ─────────────────

  /** Replace the segment list (ascending seq). Parsed segments whose refs are
   * no longer present are evicted from the parsed cache. */
  setSegments(segs: SegmentRef[]): void {
    const keep = new Set(segs.map((s) => s.fileId))
    for (const [fileId, e] of [...this.loaded]) {
      if (!keep.has(fileId)) {
        this.loaded.delete(fileId)
        this.loadedBytes -= e.bytes
      }
    }
    this._segments = [...segs].sort((a, b) => a.seq - b.seq)
    for (const s of this._segments) this.nextSeq = Math.max(this.nextSeq, s.seq + 1)
  }

  get segments(): SegmentRef[] {
    return this._segments
  }

  get walOpsPending(): number {
    return this.memtable.length + this.immutables.reduce((n, m) => n + m.length, 0)
  }

  /** Collection-level drops (durable via the sync doc; folded by compaction). */
  get dropsMap(): Record<string, string> {
    return Object.fromEntries(this.drops)
  }

  /**
   * MERGE remote drops (resurrection fix): a local drop is never REMOVED by a
   * consume — a stale remote doc (pre-drop state) used to wholesale-replace
   * the map and resurrect a deleted collection during convergence. Newer
   * remote drops still land; recreation (a newer record after the drop)
   * clears the drop via put().
   */
  setDrops(drops: Record<string, string> | undefined): void {
    for (const [col, ts] of Object.entries(drops ?? {})) {
      const prev = this.drops.get(col)
      if (!prev || msOf(prev) < msOf(ts)) this.drops.set(col, ts)
    }
  }

  /**
   * THE DURABILITY INVARIANT (IgnisDB WAL replay, Telegram mapping): ops from
   * a remote sync doc that are NOT yet folded into a segment stay in this
   * instance's MemTable until a seal folds them — our next sync doc is then a
   * superset and can never fold ops away. Latest-ts wins per key.
   *
   * TOMBSTONE SHADOW (resurrection fix): a remote SET older-or-equal to a
   * LOCAL tombstone must NOT overwrite it. The pre-fix ingest only guarded
   * `cur.kind === 'live'` — a stale remote doc (the rival's pre-delete state)
   * resurrected deleted keys DURING the chain-validation repair, re-losing
   * the deletes the repair was supposed to save (rig proof: 10 concurrent
   * deletes → all durable:true → 5 lost with even/odd instance split).
   */
  ingestRemoteOps(ops: LsmOp[]): void {
    for (const op of ops) {
      const ck = compositeKey(op.collection, op.key)
      const cur = decodeValue(this.memtable.get(ck))
      if (op.op === 'set') {
        // A local tombstone at-or-newer than the remote SET shadows it.
        if (cur && cur.kind === 'tomb' && cur.ts >= msOf(op.ts)) continue
        if (cur && cur.kind === 'live' && msOf(cur.rec.updatedAt) > msOf(op.ts)) continue
        const prevLive = cur && cur.kind === 'live' ? cur.rec : null
        const rec: RecordEntry = {
          id: op.id ?? prevLive?.id ?? '',
          userId: op.userId ?? prevLive?.userId ?? this.dbUserId,
          collection: op.collection,
          key: op.key,
          value: op.value ?? '',
          valueType: op.valueType ?? 'string',
          telegramMessageId: null,
          valueRef: op.valueRef ?? null,
          createdAt: op.createdAt ?? prevLive?.createdAt ?? op.ts,
          updatedAt: op.ts,
        }
        this.put(rec, true)
      } else {
        if (cur && cur.kind === 'tomb' && cur.ts >= msOf(op.ts)) continue
        this.tombstone(op.collection, op.key, op.ts, true)
      }
    }
  }

  /**
   * Seed local memory from restored records (legacy restore paths). Only
   * genuinely-unknown keys are ingested (post-migration this is a no-op); the
   * entries ride the next sync doc — superset semantics keep it safe.
   */
  ingestRecords(recs: RecordEntry[], cap = 5000): number {
    let ingested = 0
    for (const rec of recs) {
      if (ingested >= cap) break
      if (this.getSync(rec.collection, rec.key)) continue
      this.put(rec, true)
      ingested++
    }
    return ingested
  }

  // ─── Write path (sync — the durable Telegram upload happens in the sync
  //     layer, exactly like IgnisDB's WAL+MemTable precede the SSTable) ──────

  /** Insert/update one record (MemTable + TieredCache + local WAL). */
  put(rec: RecordEntry, fromRemote = false): void {
    const ck = compositeKey(rec.collection, rec.key)

    // A collection drop at-or-newer than this record shadows it (delete →
    // stale recreate). A strictly newer record clears the drop (recreate).
    const dropTs = this.drops.get(rec.collection)
    if (dropTs && msOf(dropTs) >= msOf(rec.updatedAt)) {
      this.cache.delete(ck)
      return
    }
    if (dropTs) this.drops.delete(rec.collection)

    const prev = decodeValue(this.memtable.get(ck))
    const prevLive = prev && prev.kind === 'live' ? prev.rec : null

    if (!fromRemote && this.wal) {
      try {
        this.wal.appendSync(WAL_PUT, ck, encodeLive(rec))
      } catch {
        /* local WAL is best-effort crash recovery only */
      }
    }
    this.memtable.put(ck, encodeLive(rec))
    this.cache.put(ck, { ...rec })
    if (prevLive) {
      if (prevLive.collection !== rec.collection) {
        this.bumpCollection(prevLive.collection, -1)
        this.bumpCollection(rec.collection, 1)
      }
    } else {
      // First record in a collection: its createdAt is the collection's.
      if (!this.collectionCounts.has(rec.collection)) {
        this.collectionCreated.set(rec.collection, rec.createdAt)
      }
      this.bumpCollection(rec.collection, 1)
    }
    this.counters.writes++
  }

  /** Delete one key (tombstone; stale tombstones are skipped). */
  tombstone(collection: string, key: string, tsIso?: string, fromRemote = false): void {
    const ck = compositeKey(collection, key)
    const prev = decodeValue(this.memtable.get(ck))
    const ts = msOf(tsIso ?? new Date().toISOString())
    const existingLive = prev && prev.kind === 'live' ? prev.rec : null
    if (existingLive && msOf(existingLive.updatedAt) > ts) return
    if (prev && prev.kind === 'tomb' && prev.ts >= ts) return

    if (!fromRemote && this.wal) {
      try {
        this.wal.appendSync(WAL_DELETE, ck, encodeTomb(ts))
      } catch {
        /* best-effort */
      }
    }
    this.memtable.put(ck, encodeTomb(ts))
    this.cache.delete(ck)
    if (existingLive) this.bumpCollection(existingLive.collection, -1)
    this.counters.deletes++
  }

  /**
   * Range drop: delete an ENTIRE collection without per-key tombstone floods
   * (a 100k-key deleteCollection would otherwise blow the MemTable + sync
   * doc). Reads of the collection are shadowed until compaction folds the
   * drop; the drop itself is durable via the sync doc.
   */
  dropCollection(collection: string, tsIso?: string): void {
    const ts = tsIso ?? new Date().toISOString()
    const prev = this.drops.get(collection)
    if (prev && msOf(prev) >= msOf(ts)) return
    this.drops.set(collection, ts)
    // Sweep live entries out of the memory tiers (counters stay honest).
    const start = compositeKey(collection, '')
    const end = compositePrefixEnd(collection)
    const toRemove: Buffer[] = []
    for (const [k, v] of this.memtable.rangeIter(start, end)) {
      const d = decodeValue(v)
      if (d && d.kind === 'live') toRemove.push(k)
    }
    for (const k of toRemove) this.memtable.delete(k)
    for (const k of this.cache.keys()) {
      const sp = splitComposite(k)
      if (sp && sp.collection === collection) this.cache.delete(k)
    }
    this.collectionCounts.delete(collection)
    this.collectionCreated.delete(collection)
    this.counters.deletes++
  }

  // ─── Read path ───────────────────────────────────────────────────────────

  /** Memory-tier lookup (cache → memtable → immutables → parsed segments). */
  getSync(collection: string, key: string): RecordEntry | null {
    this.counters.reads++
    const ck = compositeKey(collection, key)
    const rec = this.lookupMemory(ck)
    if (!rec) return null
    const dropTs = this.drops.get(rec.collection)
    if (dropTs && msOf(dropTs) >= msOf(rec.updatedAt)) return null
    return rec
  }

  private lookupMemory(ck: Buffer): RecordEntry | null {
    // 1. Hot cache (LRU) — the cache tracks its own hit/miss stats.
    const cached = this.cache.get(ck)
    if (cached) return cached as RecordEntry

    // 2. MemTable, then 3. immutable MemTables, newest-first (tombstone-aware).
    const mem = decodeValue(this.memtable.get(ck))
    if (mem) {
      if (mem.kind === 'tomb') return null
      this.cache.put(ck, mem.rec)
      return mem.rec
    }
    for (let i = this.immutables.length - 1; i >= 0; i--) {
      const v = this.immutables[i].get(ck)
      if (v !== null) {
        const d = decodeValue(v)
        if (!d || d.kind === 'tomb') return null
        this.cache.put(ck, d.rec)
        return d.rec
      }
    }

    // 4. Parsed segments (newest first; range pruning from the refs).
    for (let i = this._segments.length - 1; i >= 0; i--) {
      const seg = this._segments[i]
      if (!this.rangeContains(seg, ck)) continue
      const sst = this.loadedSst(seg)
      if (!sst) continue
      this.counters.sstableReads++
      const raw = sst.get(ck)
      if (raw === null) continue
      const d = decodeValue(raw)
      if (!d) continue
      if (d.kind === 'tomb') return null
      this.cache.put(ck, d.rec)
      return d.rec
    }
    return null
  }

  /**
   * Full read-through: on a memory miss, download the ONE segment whose
   * [firstKey,lastKey] range contains the key (range pruning from the refs —
   * no manifest download needed), parse, cache, retry.
   */
  async get(collection: string, key: string): Promise<RecordEntry | null> {
    const hit = this.getSync(collection, key)
    if (hit) return hit
    const ck = compositeKey(collection, key)
    const candidates = [...this._segments].reverse().filter((s) => this.rangeContains(s, ck))
    for (const seg of candidates) {
      if (this.loadedSst(seg)) continue // already examined in memory tiers
      const sst = await this.loadSegment(seg)
      if (!sst) continue
      this.counters.sstableReads++
      const raw = sst.get(ck)
      if (raw === null) continue
      const d = decodeValue(raw)
      if (!d) continue
      if (d.kind === 'tomb') return null
      const dropTs = this.drops.get(collection)
      if (dropTs && msOf(dropTs) >= msOf(d.rec.updatedAt)) return null
      this.cache.put(ck, d.rec)
      return d.rec
    }
    return null
  }

  /**
   * Materialize records (sorted by key within the filter). Memory tiers +
   * parsed segments — call ensureSegmentsLoaded() (or scan()) for full
   * coverage when segments may be cold.
   */
  scanSync(collection?: string): RecordEntry[] {
    const start = collection !== undefined ? compositeKey(collection, '') : null
    const end = collection !== undefined ? compositePrefixEnd(collection) : null

    type Item = { k: Buffer; v: Buffer }
    const collect = (iter: IterableIterator<[Buffer, Buffer]>): Item[] => {
      const out: Item[] = []
      for (const [k, v] of iter) {
        if (start && Buffer.compare(k, start) < 0) continue
        if (end && Buffer.compare(k, end) > 0) continue
        out.push({ k, v })
      }
      return out
    }

    // Sources ordered newest-first; first writer wins per key in the merge map.
    const sources: Item[][] = [
      collect(this.memtable.items()),
      ...this.immutables.map((m) => collect(m.items())),
      ...[...this._segments].reverse().map((seg) => {
        const sst = this.loadedSst(seg)
        if (!sst) return []
        const out: Item[] = []
        for (const e of sst.iterAll()) {
          if (start && Buffer.compare(e.key, start) < 0) continue
          if (end && Buffer.compare(e.key, end) > 0) continue
          out.push({ k: e.key, v: e.value })
        }
        return out
      }),
    ]
    const merged = new Map<string, Item>()
    for (const src of sources) {
      for (const item of src) {
        const hk = item.k.toString('hex')
        if (!merged.has(hk)) merged.set(hk, item)
      }
    }
    const out: RecordEntry[] = []
    const sorted = [...merged.values()].sort((a, b) => Buffer.compare(a.k, b.k))
    for (const item of sorted) {
      const d = decodeValue(item.v)
      if (!d || d.kind !== 'live') continue
      const dropTs = this.drops.get(d.rec.collection)
      if (dropTs && msOf(dropTs) >= msOf(d.rec.updatedAt)) continue
      out.push(d.rec)
    }
    return out
  }

  /**
   * Materialize records with FULL dataset coverage: every segment is loaded
   * TRANSIENTLY (download + parse + extract, then release — the parsed cache
   * is byte-budgeted and by design cannot hold a dataset larger than the
   * budget, so scans must never depend on cache residency), merged with the
   * memory tiers (newest-first), drops/tombstones applied. The output array
   * is the caller's materialization cost (same as any full-list API).
   */
  async scan(collection?: string): Promise<RecordEntry[]> {
    const start = collection !== undefined ? compositeKey(collection, '') : null
    const end = collection !== undefined ? compositePrefixEnd(collection) : null

    type Item = { k: Buffer; v: Buffer }
    const merged = new Map<string, Item>()
    /** Per-key source priority: lower = newer. Memory tiers = -1 (newest),
     * segments by descending-seq order (i). Concurrent workers resolve
     * deterministically through this map. */
    const priority = new Map<string, number>()
    const offer = (item: Item, prio: number): void => {
      if (start && Buffer.compare(item.k, start) < 0) return
      if (end && Buffer.compare(item.k, end) > 0) return
      const hk = item.k.toString('hex')
      const existing = priority.get(hk)
      if (existing === undefined || existing > prio) {
        priority.set(hk, prio)
        merged.set(hk, item)
      }
    }

    // 1. Memory tiers (newest: priority -1, then immutables newest-first).
    for (const [k, v] of this.memtable.items()) offer({ k, v }, -1)
    for (let m = this.immutables.length - 1; m >= 0; m--) {
      for (const [k, v] of this.immutables[m].items()) offer({ k, v }, -1)
    }

    // 2. Segments, newest-first (descending seq = priority 0, 1, 2…),
    //    TRANSIENTLY loaded: bounded download width, each parsed SSTable
    //    released after extraction — RAM stays bounded no matter how many
    //    segments the dataset spans.
    const ordered = [...this._segments].reverse()
    let next = 0
    const workers = Array.from({ length: Math.max(1, Math.min(6, ordered.length)) }, async () => {
      for (;;) {
        const i = next++
        if (i >= ordered.length) return
        const seg = ordered[i]
        // Prefer the parsed cache when the segment is already resident.
        const resident = this.loadedSst(seg)
        const sst = resident ?? (await this.loadSegmentTransient(seg))
        if (!sst) continue
        for (const e of sst.iterAll()) offer({ k: e.key, v: e.value }, i)
      }
    })
    await Promise.all(workers)

    const out: RecordEntry[] = []
    const sorted = [...merged.values()].sort((a, b) => Buffer.compare(a.k, b.k))
    for (const item of sorted) {
      const d = decodeValue(item.v)
      if (!d || d.kind !== 'live') continue
      const dropTs = this.drops.get(d.rec.collection)
      if (dropTs && msOf(dropTs) >= msOf(d.rec.updatedAt)) continue
      out.push(d.rec)
    }
    return out
  }

  /** Download + parse every segment (parallel, bounded width). Populates
   * the parsed-segment cache (LRU, byte-budgeted) — used by rehydrate, NOT
   * by scans (a budget-sized cache cannot hold a dataset larger than the
   * budget; scans load transiently instead). */
  async ensureSegmentsLoaded(width = 6): Promise<void> {
    const missing = this._segments.filter((s) => !this.loadedSst(s))
    if (missing.length === 0) return
    let next = 0
    const workers = Array.from({ length: Math.max(1, Math.min(width, missing.length)) }, async () => {
      for (;;) {
        const i = next++
        if (i >= missing.length) return
        await this.loadSegment(missing[i])
      }
    })
    await Promise.all(workers)
  }

  /** Transient segment load: download + parse WITHOUT inserting into the
   * parsed cache (bounded RAM: the parsed SSTable is released as soon as the
   * caller is done with it). */
  private async loadSegmentTransient(seg: SegmentRef): Promise<SSTable | null> {
    const io = this.io
    if (!io) return null
    const raw = await io.downloadSegment(seg.fileId)
    if (!raw) return null
    try {
      return SSTable.from(raw)
    } catch {
      return null
    }
  }

  // ─── Seal (MemTable → L0 segment) — IgnisDB flush_memtable ───────────────

  /** Seal thresholds crossed? */
  needsSeal(): boolean {
    return this.memtable.length >= MEMTABLE_MAX_OPS || this.memtable.sizeBytes >= MEMTABLE_MAX_BYTES
  }

  /**
   * The unsealed op set — MemTable + immutables (unpinned sealed data) as
   * ops. This is the sync doc's `ops` array and the durability superset: ops
   * leave this set ONLY when a verified pin folds them into segments.
   */
  unsealedOps(): LsmOp[] {
    const ops: LsmOp[] = []
    const emit = (iter: IterableIterator<[Buffer, Buffer]>): void => {
      for (const [k, v] of iter) {
        const sp = splitComposite(k)
        if (!sp) continue
        const d = decodeValue(v)
        if (!d) continue
        if (d.kind === 'tomb') {
          ops.push({ op: 'del', collection: sp.collection, key: sp.key, ts: new Date(d.ts).toISOString() })
        } else {
          ops.push({
            op: 'set',
            collection: sp.collection,
            key: sp.key,
            ts: d.rec.updatedAt,
            userId: d.rec.userId,
            value: d.rec.value,
            valueType: d.rec.valueType,
            valueRef: d.rec.valueRef ?? null,
            id: d.rec.id,
            createdAt: d.rec.createdAt,
          })
        }
      }
    }
    emit(this.memtable.items())
    for (const m of this.immutables) emit(m.items())
    return ops
  }

  /**
   * Seal the MemTable into immutable segment documents (single-flight).
   * Faithful to IgnisDB flush_memtable: swap → immutables → build SSTable →
   * upload; on SUCCESS the immutable stays until the sync layer confirms the
   * pin (sealConfirmed); on FAILURE the immutable merges back into the
   * MemTable (restore-on-failure) so the ops ride the next sync doc instead.
   */
  async seal(io?: LsmSegmentIo): Promise<SegmentRef[] | null> {
    if (this.sealTask) return this.sealTask
    this.sealTask = this.doSeal(io ?? this.io)
    try {
      return await this.sealTask
    } finally {
      this.sealTask = null
    }
  }

  private async doSeal(io: LsmSegmentIo | null): Promise<SegmentRef[] | null> {
    if (!io) return null
    if (this.memtable.length === 0) return []
    // Swap (IgnisDB: immutables.append(old); fresh MemTable takes new writes).
    const old = this.memtable
    this.memtable = new SkipList()
    this.immutables.push(old)
    try {
      const entries: Array<{ key: Buffer; value: Buffer }> = [...old.items()].map(([key, value]) => ({ key, value }))
      const shards = shardEntries(entries)
      const refs: SegmentRef[] = []
      let seq = this.nextSeq
      for (const shard of shards) {
        const raw = buildSSTable(shard)
        const sent = await io.uploadSegment(raw, `seal-${seq}`)
        if (!sent) {
          this.restoreImmutable()
          return null
        }
        refs.push({
          seq,
          fileId: sent.fileId,
          messageId: sent.messageId,
          count: shard.length,
          bytes: sent.bytes,
          firstKey: shard[0].key.toString('utf8'),
          lastKey: shard[shard.length - 1].key.toString('utf8'),
        })
        this.nextSeq = ++seq
        // Cache the sealed data locally so imminent reads don't re-download.
        try {
          this.cacheLoaded(sent.fileId, SSTable.from(raw), raw.length)
        } catch {
          /* parsed-cache population is best-effort */
        }
      }
      this.counters.seals++
      return refs
    } catch {
      this.restoreImmutable()
      return null
    }
  }

  /**
   * Called by the sync layer AFTER the new segment refs are pinned + verified:
   * the immutable's ops are durably folded — drop it + truncate the local WAL.
   */
  sealConfirmed(refs: SegmentRef[]): void {
    this.setSegments([...this._segments, ...refs])
    if (this.immutables.length > 0) this.immutables.shift()
    try {
      this.wal?.truncate()
    } catch {
      /* best-effort */
    }
  }

  /** Merge the newest immutable back into the MemTable (IgnisDB's
   * restore-on-failure path). */
  private restoreImmutable(): void {
    const old = this.immutables.pop()
    if (!old) return
    for (const [k, v] of old.items()) {
      const cur = decodeValue(this.memtable.get(k))
      const inD = decodeValue(v)
      if (!inD) continue
      if (cur && cur.kind === 'live' && inD.kind === 'live' && msOf(cur.rec.updatedAt) > msOf(inD.rec.updatedAt)) continue
      this.memtable.put(k, v)
    }
  }

  // ─── Compaction — IgnisDB compact() over Telegram docs ────────────────────

  /**
   * Full-merge compaction (IgnisDB's strategy): k-way merge ALL segments +
   * memory tiers, newest wins, TTL-expired tombstones + dropped collections
   * folded away, re-sharded to the segment caps, uploaded. Old docs are
   * deleted by the sync layer AFTER the pin. Returns the new refs (null on
   * failure, [] when the compaction empties everything).
   */
  async compact(io?: LsmSegmentIo): Promise<SegmentRef[] | null> {
    if (this.compactTask) return this.compactTask
    this.compactTask = this.doCompact(io ?? this.io)
    try {
      return await this.compactTask
    } finally {
      this.compactTask = null
    }
  }

  private async doCompact(io: LsmSegmentIo | null): Promise<SegmentRef[] | null> {
    if (!io) return null
    if (this._segments.length < 2) return null
    // Join any in-flight seal FIRST (its immutable ops must be either folded
    // or still pending — never both dropped and duplicated).
    if (this.sealTask) await this.sealTask.catch(() => null)
    // SNAPSHOT the merge set: seals that land while we upload are APPENDED by
    // their own pin + sealConfirmed — compactConfirmed swaps out exactly the
    // snapshot, never the whole list (that race lost 17 of 20 segments in
    // the rig: compaction replaced concurrent seals wholesale).
    const snapshot = [...this._segments]
    this.compactReplaced = snapshot
    await this.ensureSegmentsLoaded()
    // Sources ordered newest-first: memtable, immutables, SNAPSHOT segments
    // (descending seq). Segments sealed after the snapshot are NOT merged —
    // they survive the swap and stay individually referenced.
    const sources: Array<{ key: Buffer; value: Buffer }>[] = [
      [...this.memtable.items()].map(([key, value]) => ({ key, value })),
      ...this.immutables.map((m) => [...m.items()].map(([key, value]) => ({ key, value }))),
      ...snapshot.reverse().map((seg) => {
        const sst = this.loadedSst(seg)
        return sst ? [...sst.iterAll()].map((e) => ({ key: e.key, value: e.value })) : []
      }),
    ]
    const merged = new Map<string, { key: Buffer; value: Buffer }>()
    for (const src of sources) {
      for (const item of src) {
        const hk = item.key.toString('hex')
        if (!merged.has(hk)) merged.set(hk, item)
      }
    }
    // Tombstone TTL mirrors the store's RecordTombstone TTL (7 days).
    const tombCutoff = Date.now() - 7 * 24 * 60 * 60 * 1000
    const entries: Array<{ key: Buffer; value: Buffer }> = []
    for (const item of merged.values()) {
      const d = decodeValue(item.value)
      if (!d) continue
      if (d.kind === 'tomb') {
        if (d.ts < tombCutoff) continue // TTL-expired → fold away
        entries.push(item)
        continue
      }
      const sp = splitComposite(item.key)
      const dropTs = sp ? this.drops.get(sp.collection) : undefined
      if (dropTs && msOf(dropTs) >= msOf(d.rec.updatedAt)) continue // range drop folded
      entries.push(item)
    }
    entries.sort((a, b) => Buffer.compare(a.key, b.key))
    if (entries.length === 0) return []
    const shards = shardEntries(entries)
    const refs: SegmentRef[] = []
    let seq = this.nextSeq
    for (const shard of shards) {
      const raw = buildSSTable(shard)
      const sent = await io.uploadSegment(raw, `compact-${seq}`)
      if (!sent) return null
      refs.push({
        seq,
        fileId: sent.fileId,
        messageId: sent.messageId,
        count: shard.length,
        bytes: sent.bytes,
        firstKey: shard[0].key.toString('utf8'),
        lastKey: shard[shard.length - 1].key.toString('utf8'),
      })
      this.nextSeq = ++seq
      try {
        this.cacheLoaded(sent.fileId, SSTable.from(raw), raw.length)
      } catch {
        /* best-effort */
      }
    }
    this.counters.compactions++
    return refs
  }

  /**
   * The segment view a compaction PIN should carry: current segments with
   * the in-flight compaction's snapshot swapped for the new refs (mirrors
   * what compactConfirmed will set — seals that landed mid-compaction stay
   * referenced in BOTH the durable doc and the engine).
   */
  compactedViewForPin(refs: SegmentRef[]): SegmentRef[] {
    const replaced = new Set(this.compactReplaced.map((r) => r.fileId))
    return [...this._segments.filter((s) => !replaced.has(s.fileId)), ...refs].sort((a, b) => a.seq - b.seq)
  }

  /** Read-only copy of the in-flight compaction's merge snapshot (for
   * post-pin cleanup of exactly the superseded docs). */
  compactSnapshot(): SegmentRef[] {
    return [...this.compactReplaced]
  }

  /**
   * Called by the sync layer AFTER a compaction pin: swap EXACTLY the
   * snapshot the compaction merged for the new refs — segments sealed while
   * the compaction uploaded stay referenced (never wholesale-replaced) —
   * then fold the dropped collections + recompute counters.
   */
  compactConfirmed(refs: SegmentRef[]): void {
    const replaced = new Set(this.compactReplaced.map((r) => r.fileId))
    this.compactReplaced = []
    this.setSegments([...this._segments.filter((s) => !replaced.has(s.fileId)), ...refs])
    for (const c of [...this.drops.keys()]) {
      if (!this.collectionCounts.has(c)) this.drops.delete(c)
    }
    // Recompute the counters from segment data — but ONLY when every segment
    // is parsed (an unparsed post-snapshot segment would silently vanish from
    // the recount; keeping the existing counters is strictly safer there —
    // compaction preserves the record set, so the old counters remain valid
    // modulo TTL-folded tombstones).
    if (this._segments.every((s) => this.loadedSst(s))) {
      this.recomputeCountsFromSegments()
    }
  }

  /** Recompute per-collection counters (and earliest createdAt) from the
   * live segment data (used after compaction/rehydrate; O(total parsed
   * entries), off the request path). */
  private recomputeCountsFromSegments(): void {
    const counts = new Map<string, number>()
    const created = new Map<string, string>()
    const seen = new Set<string>()
    // Newest-first across segments.
    for (let i = this._segments.length - 1; i >= 0; i--) {
      const sst = this.loadedSst(this._segments[i])
      if (!sst) continue
      for (const e of sst.iterAll()) {
        const hk = e.key.toString('hex')
        if (seen.has(hk)) continue
        seen.add(hk)
        const d = decodeValue(e.value)
        if (!d || d.kind !== 'live') continue
        const sp = splitComposite(e.key)
        if (!sp) continue
        const dropTs = this.drops.get(sp.collection)
        if (dropTs && msOf(dropTs) >= msOf(d.rec.updatedAt)) continue
        counts.set(sp.collection, (counts.get(sp.collection) ?? 0) + 1)
        const prevCreated = created.get(sp.collection)
        if (!prevCreated || d.rec.createdAt < prevCreated) created.set(sp.collection, d.rec.createdAt)
      }
    }
    // Fold memory-tier entries on top (they win by recency): the MemTable
    // AND the immutable MemTables (seal-in-flight data that is not yet in
    // any segment — skipping them drifted the counters by exactly one
    // seal's worth during concurrent seal+compaction runs).
    const foldMemory = (skipSeen: boolean, iter: IterableIterator<[Buffer, Buffer]>): void => {
      for (const [k, v] of iter) {
        const sp = splitComposite(k)
        if (!sp) continue
        if (skipSeen && seen.has(k.toString('hex'))) continue
        const d = decodeValue(v)
        if (!d || d.kind !== 'live') continue
        const dropTs = this.drops.get(sp.collection)
        if (dropTs && msOf(dropTs) >= msOf(d.rec.updatedAt)) continue
        counts.set(sp.collection, (counts.get(sp.collection) ?? 0) + 1)
        const prevCreated = created.get(sp.collection)
        if (!prevCreated || d.rec.createdAt < prevCreated) created.set(sp.collection, d.rec.createdAt)
      }
    }
    foldMemory(true, this.memtable.items())
    for (const m of this.immutables) foldMemory(false, m.items())
    this.collectionCounts = counts
    this.collectionCreated = created
  }

  /** Reset per-collection counters from the sync doc (post-rehydrate). */
  setCollectionCounts(counts: Record<string, number> | undefined): void {
    this.collectionCounts = new Map(Object.entries(counts ?? {}))
  }

  /** Per-collection earliest createdAt (UI display). */
  setCollectionCreated(created: Record<string, string> | undefined): void {
    this.collectionCreated = new Map(Object.entries(created ?? {}))
  }

  collectionCreatedView(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [name, ts] of this.collectionCreated) {
      if (this.drops.has(name)) continue
      out[name] = ts
    }
    return out
  }

  // ─── Counters / stats ────────────────────────────────────────────────────

  recordCount(): number {
    let n = 0
    for (const [name, count] of this.collectionCounts) {
      if (this.drops.has(name)) continue // drop-shadowed: not live
      n += count
    }
    return n
  }

  collectionCountsView(): Record<string, number> {
    // Drop-shadowed collections are NOT live (their records are shadowed by
    // getSync/scan; the counts map may still carry a stale count from a
    // consumed remote doc). Filtering here keeps listCollections/stats and
    // the next sync doc's counts consistent with the read path.
    const out: Record<string, number> = {}
    for (const [name, count] of this.collectionCounts) {
      if (this.drops.has(name)) continue
      out[name] = count
    }
    return out
  }

  private bumpCollection(name: string, delta: number): void {
    const cur = this.collectionCounts.get(name) ?? 0
    const next = cur + delta
    if (next <= 0) this.collectionCounts.delete(name)
    else this.collectionCounts.set(name, next)
  }

  stats(): LsmEngineStats {
    return {
      ...this.counters,
      memtableEntries: this.memtable.length,
      memtableBytes: this.memtable.sizeBytes,
      memtableMaxOps: MEMTABLE_MAX_OPS,
      memtableMaxBytes: MEMTABLE_MAX_BYTES,
      sstableCount: this._segments.length,
      sstableTotalBytes: this._segments.reduce((s, x) => s + x.bytes, 0),
      sstableLoaded: this.loaded.size,
      sstableLoadedBytes: this.loadedBytes,
      segmentCacheMaxBytes: this.segmentCacheBudget,
      walSizeBytes: this.wal?.sizeBytes ?? 0,
      recordCount: this.recordCount(),
      collectionCount: this.collectionCounts.size,
      droppedCollections: this.drops.size,
      cache: this.cache.stats(),
    }
  }

  // ─── Segment cache helpers ────────────────────────────────────────────────

  private rangeContains(seg: SegmentRef, ck: Buffer): boolean {
    const first = Buffer.from(seg.firstKey, 'utf8')
    const last = Buffer.from(seg.lastKey, 'utf8')
    return Buffer.compare(ck, first) >= 0 && Buffer.compare(ck, last) <= 0
  }

  private loadedSst(seg: SegmentRef): SSTable | null {
    const e = this.loaded.get(seg.fileId)
    if (!e) return null
    e.at = Date.now()
    return e.sst
  }

  private async loadSegment(seg: SegmentRef): Promise<SSTable | null> {
    const io = this.io
    if (!io) return null
    const raw = await io.downloadSegment(seg.fileId)
    if (!raw) return null
    try {
      const sst = SSTable.from(raw)
      this.cacheLoaded(seg.fileId, sst, raw.length)
      return sst
    } catch {
      return null
    }
  }

  private cacheLoaded(fileId: string, sst: SSTable, bytes: number): void {
    const existing = this.loaded.get(fileId)
    if (existing) {
      this.loadedBytes -= existing.bytes
      this.loaded.delete(fileId)
    }
    const accounted = Math.max(1, bytes || sst.sizeBytes)
    this.loaded.set(fileId, { sst, at: Date.now(), bytes: accounted })
    this.loadedBytes += accounted
    this.evictSegmentCache()
  }

  private evictSegmentCache(): void {
    while (this.loadedBytes > this.segmentCacheBudget && this.loaded.size > 1) {
      let oldestKey: string | null = null
      let oldestAt = Infinity
      for (const [k, v] of this.loaded) {
        if (v.at < oldestAt) {
          oldestAt = v.at
          oldestKey = k
        }
      }
      if (!oldestKey) break
      const e = this.loaded.get(oldestKey)
      this.loaded.delete(oldestKey)
      if (e) this.loadedBytes -= e.bytes
    }
  }

  // ─── Local WAL replay (dev/standalone crash recovery) ─────────────────────

  private replayLocalWal(): void {
    if (!this.wal) return
    try {
      for (const entry of this.wal.replay()) {
        const d = decodeValue(entry.value)
        if (entry.type === WAL_PUT && d && d.kind === 'live') {
          this.memtable.put(entry.key, entry.value)
          this.bumpCollection(d.rec.collection, 1)
        } else if (entry.type === WAL_DELETE) {
          this.memtable.put(entry.key, entry.value)
        }
      }
    } catch {
      /* corrupt local WAL — ignore */
    }
  }

  /** Close local file handles + drop caches (engine registry eviction). */
  dispose(): void {
    try {
      this.wal?.close()
    } catch {
      /* best-effort */
    }
    this.wal = null
    this.loaded.clear()
    this.loadedBytes = 0
  }
}

// ─── Shard helper (V6 chunk caps applied to LSM segments) ───────────────────

/** Public sharder for the migration path (records → segment-sized shards). */
export function shardSegmentEntries(
  entries: Array<{ key: Buffer; value: Buffer }>,
): Array<Array<{ key: Buffer; value: Buffer }>> {
  return shardEntries(entries)
}

function shardEntries(entries: Array<{ key: Buffer; value: Buffer }>): Array<Array<{ key: Buffer; value: Buffer }>> {
  const shards: Array<Array<{ key: Buffer; value: Buffer }>> = []
  let cur: Array<{ key: Buffer; value: Buffer }> = []
  let curBytes = 0
  for (const e of entries) {
    const sz = e.key.length + e.value.length
    if (cur.length > 0 && (cur.length >= SEGMENT_TARGET_RECORDS || curBytes + sz > SEGMENT_TARGET_BYTES)) {
      shards.push(cur)
      cur = []
      curBytes = 0
    }
    cur.push(e)
    curBytes += sz
  }
  if (cur.length > 0) shards.push(cur)
  return shards
}
