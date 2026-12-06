/**
 * OnyxBase — V8 'Fusion' engine: the collection-text-file database.
 *
 * V8 Fusion replaces the V7 Ignis LSM-Tree with a deliberately simpler and
 * faster physical layout that matches how Telegram actually behaves:
 *
 *   database/
 *   ├── collections/<name>.txt   → ONE small gzipped JSON text document per
 *   │                              collection (per shard for large ones),
 *   │                              rewritten write-and-replace on change
 *   ├── files/…                   → binary blobs as Telegram documents
 *   └── system/
 *       ├── indexes.json          → the pinned account index (per-collection
 *       │                            rev + shard file_ids)
 *       ├── metadata.json         → the account "core" doc (identity manifest)
 *       └── version.json          → the architecture version marker
 *
 * Why it is fast:
 *   - READS are served from the in-memory collection snapshot (Map lookups —
 *     a hit costs microseconds); cold collections lazily download exactly the
 *     ONE collection file they need (never the whole database).
 *   - WRITES apply to the in-memory snapshot instantly (the pending overlay)
 *     and are flushed by a coalesced, debounced sync that rewrites only the
 *     affected shard files — a 100-300KB text file upload is nearly instant,
 *     so a small collection write costs ONE document upload + ONE index pin
 *     edit.
 *   - LARGE collections are deterministically sharded by key hash: an
 *     individual key change rewrites only its own shard — unrelated shards,
 *     collections, and accounts are never touched. A million-key collection
 *     never slows down a small one.
 *   - The pinned index carries a per-collection rev (the highest Telegram
 *     message_id of that collection's files). Since Telegram message_ids are
 *     strictly increasing per chat, the rev doubles as the write-and-replace
 *     ordering token: instances reconcile by rev before every sync (no lost
 *     writes, no resurrected deletes), and readers re-check it cheaply.
 *
 * Memory contract: materialized (loaded) collections are byte-budgeted
 * (V8_MATERIALIZE_BUDGET_BYTES, default 48MB) with LRU eviction of CLEAN
 * collections — the durable refs (shards) stay, the parsed entries drop.
 * Collections with pending writes are pinned until their sync confirms
 * (evicting them would lose writes), mirroring V7's sealed-engine rule.
 *
 * This class implements the exact record-engine surface the data-store uses
 * from LsmEngine (getSync/get/put/tombstone/dropCollection/scan/scanSync/
 * collectionCountsView/stats/walOpsPending/dispose), so every record call
 * site works against V8 Fusion unchanged.
 */

import { createHash } from 'crypto'
import type { RecordEntry } from '@/lib/data-store'
import type { LsmEngineStats } from '@/lib/lsm/engine'
import type { V8CollectionRef, V8ShardRef } from '@/lib/telegram'

// ─── Environment knobs ──────────────────────────────────────────────────────

/** Raw serialized bytes per shard file target (collections split past this). */
export const V8_SHARD_TARGET_BYTES = Number(process.env.V8_SHARD_TARGET_BYTES ?? 512 * 1024)
/** Maximum shards one collection may split into (64 × 512KB = 32MB+ per collection). */
export const V8_MAX_SHARDS = Number(process.env.V8_MAX_SHARDS ?? 64)
/** Total materialized-entries budget for one engine (LRU-evicts clean collections). */
export const V8_MATERIALIZE_BUDGET_BYTES = Number(process.env.V8_MATERIALIZE_BUDGET_BYTES ?? 48 * 1024 * 1024)

// ─── Wire format (the collection text file) ─────────────────────────────────

/** One entry inside a collection file — the terse durable form of RecordEntry. */
export interface V8CollectionDocEntry {
  /** value (JSON-serialized string, same as RecordEntry.value) */
  v: string
  /** valueType */
  t: string
  /** createdAt ISO */
  c: string
  /** updatedAt ISO */
  u: string
  /** record id */
  g: string
  /** legacy per-key message pointer (unused by V8 writes; preserved) */
  m?: number | null
  /** large-value offload pointer */
  r?: { fileId: string; messageId: number; bytes: number } | null
}

/** The collection file document (one shard of one collection). */
export interface V8CollectionDoc {
  cloudkv: true
  kind: 'v8-collection'
  version: 8
  userId: string
  collection: string
  /** This file's shard index and the collection's current shard split. */
  shard: { i: number; n: number }
  entries: Record<string, V8CollectionDocEntry>
}

// ─── Document IO (bound per sync/rehydrate — no import cycle) ───────────────

export interface V8DocIo {
  /** Upload one JSON text document; returns its Telegram refs. */
  uploadDoc(json: string, fileName: string, caption: string): Promise<{ fileId: string; messageId: number; bytes: number } | null>
  /** Download + gunzip one document to its JSON text. */
  downloadDocText(fileId: string): Promise<string | null>
  /** Best-effort QUIET delete of a superseded document (never arms throttles). */
  deleteDocQuiet?(messageId: number): Promise<boolean | void>
}

// ─── Internal per-collection state ──────────────────────────────────────────

interface V8ColState {
  name: string
  /** DURABLE base entries (null = not loaded — refs only). */
  entries: Map<string, RecordEntry> | null
  /** Not-yet-durable upserts (the live write overlay). */
  pendingUpserts: Map<string, RecordEntry>
  /** Not-yet-durable deletes. */
  pendingDeletes: Set<string>
  /** Durable shard refs (null = collection not durable yet). */
  shards: V8ShardRef[] | null
  /** Durable rev — max shard message_id (write-and-replace ordering). */
  rev: number
  /** Durable raw serialized bytes + live-key count (from the index ref). */
  bytes: number
  count: number
  /** Live count maintained incrementally (base + pending overlay). */
  liveCount: number
  /** Earliest record createdAt (UI display). */
  created?: string
  /** Local pending drop (deleteCollection awaiting sync). */
  dropped: boolean
  droppedAt: string
  lastAccess: number
}

function newColState(name: string): V8ColState {
  return {
    name,
    entries: null,
    pendingUpserts: new Map(),
    pendingDeletes: new Set(),
    shards: null,
    rev: 0,
    bytes: 0,
    count: 0,
    liveCount: 0,
    dropped: false,
    droppedAt: '',
    lastAccess: Date.now(),
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/** The exact pending ops folded into one buildShardDocs() build (the commit
 * clears ONLY these — writes landing mid-upload stay in the overlay). */
export interface V8PendingFold {
  upserts: Map<string, RecordEntry>
  deletes: Set<string>
}

/** FNV-1a 32 — deterministic, fast, stable across processes/versions. */
function fnv1a(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = (h * 0x01000193) >>> 0
  }
  return h >>> 0
}

function entryBytes(rec: RecordEntry): number {
  return rec.key.length + rec.value.length + 96
}

function stateBytes(st: V8ColState): number {
  if (!st.entries) return 0
  let b = 0
  for (const r of st.entries.values()) b += entryBytes(r)
  return b
}

/** Parse a collection file into RecordEntry map (userId re-attached). */
function parseCollectionDoc(text: string, userId: string, collection: string): Map<string, RecordEntry> | null {
  let doc: V8CollectionDoc
  try {
    doc = JSON.parse(text) as V8CollectionDoc
  } catch {
    return null
  }
  if (!doc || doc.kind !== 'v8-collection' || typeof doc.entries !== 'object' || doc.entries === null) {
    return null
  }
  const out = new Map<string, RecordEntry>()
  for (const [key, e] of Object.entries(doc.entries)) {
    if (!e || typeof e.v !== 'string') continue
    out.set(key, {
      id: e.g || `${collection}|${key}`,
      userId,
      collection,
      key,
      value: e.v,
      valueType: e.t || 'string',
      telegramMessageId: e.m ?? null,
      valueRef: e.r ?? null,
      createdAt: e.c || new Date().toISOString(),
      updatedAt: e.u || e.c || new Date().toISOString(),
    })
  }
  return out
}

/** Serialize a set of entries into a collection file document. */
function buildCollectionDoc(
  userId: string,
  collection: string,
  shardI: number,
  shardN: number,
  entries: Iterable<RecordEntry>,
): V8CollectionDoc {
  const docEntries: Record<string, V8CollectionDocEntry> = {}
  for (const r of entries) {
    docEntries[r.key] = {
      v: r.value,
      t: r.valueType,
      c: r.createdAt,
      u: r.updatedAt,
      g: r.id,
      m: r.telegramMessageId ?? undefined,
      r: r.valueRef ?? undefined,
    }
  }
  return { cloudkv: true, kind: 'v8-collection', version: 8, userId, collection, shard: { i: shardI, n: shardN }, entries: docEntries }
}

/** Shard split for a collection given its serialized size (1 file per ≤ target). */
function targetShardCount(rawBytes: number, keys: number): number {
  if (rawBytes <= V8_SHARD_TARGET_BYTES) return 1
  const byBytes = Math.ceil(rawBytes / V8_SHARD_TARGET_BYTES)
  // Guard pathological shapes: 1 key of 10MB shatters into nothing useful —
  // keys bound the shard count (a shard needs at least one key).
  const byKeys = Math.max(1, keys)
  return Math.max(1, Math.min(V8_MAX_SHARDS, Math.min(byBytes, byKeys)))
}

// ─── The engine ─────────────────────────────────────────────────────────────

export class V8FusionEngine {
  readonly dbUserId: string
  readonly publicUserId: string

  private collections = new Map<string, V8ColState>()
  private io: V8DocIo | null = null
  private materializedBytes = 0
  /** Download in-flight single-flights per collection (concurrent get()s). */
  private loads = new Map<string, Promise<boolean>>()

  private counters = { reads: 0, writes: 0, deletes: 0, shardReads: 0, syncs: 0 }

  constructor(opts: { dbUserId: string; publicUserId: string }) {
    this.dbUserId = opts.dbUserId
    this.publicUserId = opts.publicUserId
  }

  bindIo(io: V8DocIo): void {
    this.io = io
  }

  /** Pending (not-yet-durable) op count — the LsmEngine-compatible liveness probe. */
  get walOpsPending(): number {
    let n = 0
    for (const st of this.collections.values()) {
      n += st.pendingUpserts.size + st.pendingDeletes.size + (st.dropped ? 1 : 0)
    }
    return n
  }

  // ─── Durable-state setters (rehydrate / sync confirm) ─────────────────────

  /**
   * Install a collection's durable state from the index pin + its files.
   * `entries` null ⇒ keep unloaded (refs only, lazy load later). When the
   * engine already has a pending overlay for this collection, the pending
   * ops are preserved ON TOP of the new durable base (read-your-writes and
   * no lost local writes across rehydrates).
   */
  setDurableCollection(name: string, entries: Map<string, RecordEntry> | null, ref: V8CollectionRef): void {
    let st = this.collections.get(name)
    if (!st) {
      st = newColState(name)
      this.collections.set(name, st)
    }
    st.lastAccess = Date.now()
    if (st.entries && st.rev === ref.rev) return // already current
    // A pending drop not yet flushed wins over the remote state (our flush
    // will remove the collection from the pin; the delete branch owns it).
    if (st.dropped && st.pendingUpserts.size === 0) return
    const prevBytes = st.entries ? stateBytes(st) : 0
    st.entries = entries
    st.shards = ref.shards ?? []
    st.rev = ref.rev
    st.bytes = ref.bytes
    st.count = ref.count
    st.created = ref.created
    st.dropped = false
    // live = durable base + pending overlay (overlay wins per key).
    st.liveCount = (entries ? entries.size : ref.count) + st.pendingUpserts.size
    for (const k of st.pendingDeletes) {
      const inBase = entries ? entries.has(k) : true // unknown base: assume durable
      if (inBase && !st.pendingUpserts.has(k)) st.liveCount = Math.max(0, st.liveCount - 1)
    }
    this.materializedBytes += (entries ? stateBytes(st) : 0) - prevBytes
    this.evictCleanCollections()
  }

  /** Does the engine already hold this collection at this durable rev? */
  hasCollectionAtRev(name: string, rev: number): boolean {
    const st = this.collections.get(name)
    return !!st && st.rev === rev && !st.dropped
  }

  /** Mirror a remote collection drop (resurrection guard). */
  mirrorRemoteDrop(name: string): void {
    const st = this.collections.get(name)
    if (!st) return
    if (st.pendingUpserts.size > 0) return // local pending writes ⇒ recreate wins
    if (st.entries) this.materializedBytes -= stateBytes(st)
    this.collections.delete(name)
  }

  /**
   * Names of collections with pending local state (overlay, drop, or brand
   * new) — the sync flushes exactly these.
   */
  pendingCollections(): string[] {
    const out: string[] = []
    for (const st of this.collections.values()) {
      if (st.dropped || st.pendingUpserts.size > 0 || st.pendingDeletes.size > 0 || st.shards === null) {
        out.push(st.name)
      }
    }
    return out
  }

  /** True when there is absolutely nothing to flush. */
  isClean(): boolean {
    return this.pendingCollections().length === 0
  }

  /**
   * Ensure a collection is materialized (downloading its shard files when
   * cold). Single-flight per collection. Returns false when the refs are
   * unreadable (caller may treat as missing).
   */
  async ensureLoaded(name: string): Promise<boolean> {
    const st = this.collections.get(name)
    if (!st) return false
    if (st.entries) return true
    const inflight = this.loads.get(name)
    if (inflight) return inflight
    const task = (async (): Promise<boolean> => {
      const io = this.io
      const s2 = this.collections.get(name)
      if (!s2 || s2.entries) return !!s2
      if (!s2.shards || s2.shards.length === 0) return false
      if (!io) return false
      const merged = new Map<string, RecordEntry>()
      // Shard downloads are independent — bounded parallelism (6).
      const queue = [...s2.shards]
      const workers = Math.min(6, queue.length)
      const pull = async (): Promise<void> => {
        while (queue.length > 0) {
          const item = queue.shift()
          if (!item) break
          const text = await io.downloadDocText(item.fileId)
          this.counters.shardReads++
          if (text === null) continue
          const parsed = parseCollectionDoc(text, this.dbUserId, name)
          if (!parsed) continue
          for (const [k, r] of parsed) merged.set(k, r)
        }
      }
      await Promise.all(Array.from({ length: Math.max(1, workers) }, () => pull()))
      if (!s2.entries) {
        s2.entries = merged
        this.materializedBytes += stateBytes(s2)
        s2.lastAccess = Date.now()
        this.evictCleanCollections()
      }
      return true
    })()
    this.loads.set(name, task)
    try {
      return await task
    } finally {
      this.loads.delete(name)
    }
  }

  /** Compute the next content split into shard documents. Also returns the
   * entry map + the PENDING-FOLD snapshot (the exact ops folded into the
   * build) — the commit uses it to clear ONLY the ops that actually made it
   * into the upload; writes that land while the upload is in flight SURVIVE
   * in the overlay (the write-clobber fix).
   */
  async buildShardDocs(
    name: string,
  ): Promise<{ docs: Array<{ i: number; json: string; entries: RecordEntry[] }>; newN: number; entries: Map<string, RecordEntry>; fold: V8PendingFold } | null> {
    const st = this.collections.get(name)
    if (!st) return null
    if (!st.entries && st.shards && st.shards.length > 0) {
      const ok = await this.ensureLoaded(name)
      if (!ok) return null // unreadable base — never blind-overwrite
    }
    // Full next content (base + pending overlay at THIS instant).
    const next = new Map<string, RecordEntry>()
    if (st.entries) for (const [k, r] of st.entries) next.set(k, r)
    const foldedUpserts = new Map<string, RecordEntry>()
    for (const [k, r] of st.pendingUpserts) {
      next.set(k, r)
      foldedUpserts.set(k, r)
    }
    const foldedDeletes = new Set<string>()
    for (const k of st.pendingDeletes) {
      next.delete(k)
      foldedDeletes.add(k)
    }
    // Estimate raw bytes for the shard split.
    let raw = 0
    for (const r of next.values()) raw += r.key.length + r.value.length + 96
    const newN = targetShardCount(raw, next.size)
    const buckets: Array<Array<RecordEntry>> = Array.from({ length: newN }, () => [])
    for (const r of next.values()) {
      buckets[fnv1a(`${name}\0${r.key}`) % newN].push(r)
    }
    const docs = buckets.map((bucket, i) => {
      const doc = buildCollectionDoc(this.dbUserId, name, i, newN, bucket)
      return { i, json: JSON.stringify(doc), entries: bucket }
    })
    return { docs, newN, entries: next, fold: { upserts: foldedUpserts, deletes: foldedDeletes } }
  }

  /**
   * Post-pin confirm: install the CONFIRMED content as the new durable base
   * and clear ONLY the pending ops that were folded into that upload. A
   * write that landed while the upload was in flight is NOT in the fold — it
   * stays pending in the overlay and flushes on the next sync round (the
   * write-clobber fix: no in-flight write is ever silently dropped).
   */
  commitDurable(name: string, ref: V8CollectionRef, entries: Map<string, RecordEntry>, fold?: V8PendingFold): void {
    const st = this.collections.get(name)
    if (!st) return
    const prevBytes = st.entries ? stateBytes(st) : 0
    st.entries = entries
    st.shards = ref.shards
    st.rev = ref.rev
    st.bytes = ref.bytes
    st.count = ref.count
    // Clear exactly the folded ops (same-record identity ⇒ unchanged since
    // the build). Late arrivals — different or missing in the fold — stay.
    if (fold) {
      for (const [k, rec] of fold.upserts) {
        if (st.pendingUpserts.get(k) === rec) st.pendingUpserts.delete(k)
      }
      for (const k of fold.deletes) st.pendingDeletes.delete(k)
    } else {
      st.pendingUpserts.clear()
      st.pendingDeletes.clear()
    }
    if (st.dropped) {
      // Drop confirmed durable: the collection is gone.
      this.materializedBytes -= prevBytes
      this.collections.delete(name)
      return
    }
    st.dropped = false
    // live = durable base + surviving overlay (overlay wins per key).
    let live = entries.size + st.pendingUpserts.size
    for (const k of st.pendingDeletes) {
      if (entries.has(k) && !st.pendingUpserts.has(k)) live = Math.max(0, live - 1)
    }
    st.liveCount = live
    this.materializedBytes += stateBytes(st) - prevBytes
    this.evictCleanCollections()
  }

  /** Confirm a pending drop without new content (deleteCollection flush). */
  commitDrop(name: string): void {
    const st = this.collections.get(name)
    if (!st) return
    if (st.entries) this.materializedBytes -= stateBytes(st)
    this.collections.delete(name)
  }

  /** True when the collection has a pending local drop awaiting flush. */
  isPendingDrop(name: string): boolean {
    const st = this.collections.get(name)
    return !!st && st.dropped
  }

  /** Durable refs view for the sync (shards may be null for new collections). */
  durableRef(name: string): { shards: V8ShardRef[] | null; rev: number; bytes: number; count: number; created?: string } | null {
    const st = this.collections.get(name)
    if (!st) return null
    return { shards: st.shards, rev: st.rev, bytes: st.bytes, count: st.liveCount, created: st.created }
  }

  /** Total durable bytes (sum of shard file bytes). */
  durableBytes(): number {
    let b = 0
    for (const st of this.collections.values()) {
      for (const s of st.shards ?? []) b += s.bytes
    }
    return b
  }

  /** Names of every collection with durable refs or live content. */
  collectionNamesView(): string[] {
    const out: string[] = []
    for (const st of this.collections.values()) {
      if (st.dropped) continue
      if (st.liveCount > 0 || (st.shards && st.shards.length > 0)) out.push(st.name)
    }
    return out
  }

  // ─── Record ops (the LsmEngine-compatible surface) ────────────────────────

  /** Insert/update one record (instant: memory overlay + counters). */
  put(rec: RecordEntry): void {
    let st = this.collections.get(rec.collection)
    if (!st) {
      st = newColState(rec.collection)
      this.collections.set(rec.collection, st)
    }
    st.lastAccess = Date.now()
    // A pending drop shadows older records; a newer record recreates.
    if (st.dropped && msOf(rec.updatedAt) > msOf(st.droppedAt)) {
      st.dropped = false
    } else if (st.dropped) {
      return // shadowed by the drop
    }
    const hadPendingDel = st.pendingDeletes.delete(rec.key)
    const hadBase = st.entries ? st.entries.has(rec.key) : false
    if (!hadPendingDel && !hadBase && !st.pendingUpserts.has(rec.key)) st.liveCount++
    st.pendingUpserts.set(rec.key, rec)
    if (!st.created) st.created = rec.createdAt
    this.counters.writes++
  }

  /** Delete one key (instant: memory overlay). */
  tombstone(collection: string, key: string, tsIso?: string): void {
    const st = this.collections.get(collection)
    if (!st) return
    st.lastAccess = Date.now()
    if (!st.pendingUpserts.has(key) && !st.pendingDeletes.has(key)) {
      const inBase = st.entries ? st.entries.has(key) : true
      if (inBase) st.liveCount = Math.max(0, st.liveCount - 1)
    }
    st.pendingUpserts.delete(key)
    st.pendingDeletes.add(key)
    void tsIso
    this.counters.deletes++
  }

  /** Range drop: delete an entire collection (one pending marker, no flood). */
  dropCollection(collection: string, tsIso?: string): void {
    const st = this.collections.get(collection)
    if (!st) return
    st.lastAccess = Date.now()
    st.dropped = true
    st.droppedAt = tsIso ?? new Date().toISOString()
    st.pendingUpserts.clear()
    st.pendingDeletes.clear()
    st.liveCount = 0
    this.counters.deletes++
  }

  /** Memory-tier lookup — microseconds when warm. */
  getSync(collection: string, key: string): RecordEntry | null {
    this.counters.reads++
    const st = this.collections.get(collection)
    if (!st) return null
    st.lastAccess = Date.now()
    if (st.dropped) return null
    const up = st.pendingUpserts.get(key)
    if (up) return { ...up }
    if (st.pendingDeletes.has(key)) return null
    const base = st.entries?.get(key)
    if (base) return { ...base }
    return null
  }

  /** Full read-through: lazily downloads the collection files on a cold miss. */
  async get(collection: string, key: string): Promise<RecordEntry | null> {
    const warm = this.getSync(collection, key)
    if (warm) return warm
    const st = this.collections.get(collection)
    if (!st || st.entries || !st.shards || st.shards.length === 0) return null
    const ok = await this.ensureLoaded(collection)
    if (!ok) return null
    return this.getSync(collection, key)
  }

  /** Materialize records from memory (loaded collections only, like V7 scanSync). */
  scanSync(collection?: string): RecordEntry[] {
    const out: RecordEntry[] = []
    for (const st of this.collections.values()) {
      if (st.dropped) continue
      if (collection !== undefined && st.name !== collection) continue
      if (st.entries) {
        for (const [k, r] of st.entries) {
          if (st.pendingDeletes.has(k)) continue
          const up = st.pendingUpserts.get(k)
          out.push(up ?? r)
        }
      }
      for (const [k, r] of st.pendingUpserts) {
        if (st.entries?.has(k)) continue // already emitted via base loop
        if (st.pendingDeletes.has(k)) continue
        out.push(r)
      }
    }
    out.sort((a, b) =>
      a.collection === b.collection ? (a.key < b.key ? -1 : 1) : a.collection < b.collection ? -1 : 1,
    )
    return out
  }

  /**
   * Full-coverage scan: cold collections download TRANSIENTLY (parse →
   * emit → release, so scans never depend on the materialize budget) and
   * are merged with the memory overlay. Large accounts stream instead of
   * blowing RAM.
   */
  async scan(collection?: string): Promise<RecordEntry[]> {
    const targets: V8ColState[] = []
    for (const st of this.collections.values()) {
      if (st.dropped) continue
      if (collection !== undefined && st.name !== collection) continue
      targets.push(st)
    }
    const io = this.io
    const out: RecordEntry[] = []
    for (const st of targets) {
      st.lastAccess = Date.now()
      if (st.entries) {
        for (const [k, r] of st.entries) {
          if (st.pendingDeletes.has(k)) continue
          const up = st.pendingUpserts.get(k)
          out.push(up ?? r)
        }
      } else if (st.shards && st.shards.length > 0 && io) {
        // Transient shard pass (bounded parallel downloads per collection).
        const queue = [...st.shards]
        const workers = Math.min(6, queue.length)
        const collect = async (): Promise<void> => {
          while (queue.length > 0) {
            const s = queue.shift()
            if (!s) break
            const text = await io.downloadDocText(s.fileId)
            this.counters.shardReads++
            if (text === null) continue
            const parsed = parseCollectionDoc(text, this.dbUserId, st.name)
            if (!parsed) continue
            for (const [k, r] of parsed) {
              if (st.pendingDeletes.has(k)) continue
              const up = st.pendingUpserts.get(k)
              out.push(up ?? r)
            }
          }
        }
        await Promise.all(Array.from({ length: Math.max(1, workers) }, () => collect()))
      } else {
        // New collection with no durable refs: pending overlay only.
      }
      for (const [k, r] of st.pendingUpserts) {
        if (st.entries?.has(k)) continue
        if (st.pendingDeletes.has(k)) continue
        out.push(r)
      }
    }
    out.sort((a, b) =>
      a.collection === b.collection ? (a.key < b.key ? -1 : 1) : a.collection < b.collection ? -1 : 1,
    )
    return out
  }

  /** Live per-collection counts (drop-shadowed excluded). */
  collectionCountsView(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const st of this.collections.values()) {
      if (st.dropped) continue
      if (st.liveCount > 0 || (st.shards && st.shards.length > 0)) out[st.name] = st.liveCount
    }
    return out
  }

  /** Per-collection earliest createdAt (UI display). */
  collectionCreatedView(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const st of this.collections.values()) {
      if (st.dropped || !st.created) continue
      out[st.name] = st.created
    }
    return out
  }

  recordCount(): number {
    let n = 0
    for (const st of this.collections.values()) {
      if (st.dropped) continue
      n += st.liveCount
    }
    return n
  }

  stats(): LsmEngineStats {
    let memEntries = 0
    let memBytes = 0
    let shardCount = 0
    let dropped = 0
    for (const st of this.collections.values()) {
      if (st.entries) {
        memEntries += st.entries.size
        memBytes += stateBytes(st)
      }
      shardCount += st.shards?.length ?? 0
      memEntries += st.pendingUpserts.size
      if (st.dropped) dropped++
    }
    const counts = this.collectionCountsView()
    return {
      writes: this.counters.writes,
      deletes: this.counters.deletes,
      reads: this.counters.reads,
      sstableReads: this.counters.shardReads,
      seals: this.counters.syncs,
      compactions: 0, // Fusion has no compaction — write-and-replace only
      memtableEntries: memEntries,
      memtableBytes: memBytes,
      memtableMaxOps: 0,
      memtableMaxBytes: V8_MATERIALIZE_BUDGET_BYTES,
      sstableCount: shardCount,
      sstableTotalBytes: this.durableBytes(),
      sstableLoaded: [...this.collections.values()].filter((s) => !!s.entries).length,
      sstableLoadedBytes: this.materializedBytes,
      segmentCacheMaxBytes: V8_MATERIALIZE_BUDGET_BYTES,
      walSizeBytes: 0, // the durable WAL is the pending overlay itself
      recordCount: this.recordCount(),
      collectionCount: Object.keys(counts).length,
      droppedCollections: dropped,
      cache: { hits: this.counters.reads, misses: this.counters.shardReads, entries: memEntries, bytes: this.materializedBytes, evictions: 0, maxBytes: V8_MATERIALIZE_BUDGET_BYTES },
    }
  }

  noteSyncConfirmed(): void {
    this.counters.syncs++
  }

  dispose(): void {
    this.collections.clear()
    this.materializedBytes = 0
  }

  /** LRU-evict CLEAN materialized collections past the budget (refs stay). */
  private evictCleanCollections(): void {
    while (this.materializedBytes > V8_MATERIALIZE_BUDGET_BYTES) {
      let victim: V8ColState | null = null
      let oldest = Infinity
      for (const st of this.collections.values()) {
        if (!st.entries) continue
        if (st.pendingUpserts.size > 0 || st.pendingDeletes.size > 0) continue // pinned: has pending writes
        if (st.lastAccess < oldest) {
          oldest = st.lastAccess
          victim = st
        }
      }
      if (!victim) break
      this.materializedBytes -= stateBytes(victim)
      victim.entries = null
    }
  }
}

function msOf(iso: string | undefined): number {
  if (!iso) return 0
  const t = Date.parse(iso)
  return Number.isNaN(t) ? 0 : t
}

// ─── Utility exports for the sync layer ─────────────────────────────────────

/** Content sha of a collection file's JSON (no-op sync short-circuit aid). */
export function collectionDocSha(json: string): string {
  return createHash('sha256').update(json, 'utf8').digest('hex')
}
