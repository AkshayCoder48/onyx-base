/**
 * Onyx Base — V7 'Ignis' chat engine (IgnisDB LSM-Tree over Telegram).
 *
 * The Telegram layout for a V7 account:
 *
 *   segments   IMMUTABLE gzipped binary documents, each an IgnisDB-format
 *              SSTable (sorted entries + sparse index + bloom filter) of the
 *              account's `collection\0key` composites. Written by seals
 *              (MemTable flush) and compaction (full merge); NEVER rewritten
 *              in place — superseded docs are deleted after a verified pin.
 *
 *   sync doc   ONE small mutable-by-replacement JSON document carrying the
 *              core (user, apiKeys, logs, files, share tokens, collection
 *              names, telegram configs — always small), the unsealed ops
 *              (the Telegram WAL — the durability invariant superset), the
 *              segment refs, the per-collection counters and the collection
 *              drops. A durable write uploads ONLY this document, then edits
 *              the pinned index: ~4 small Bot API calls, sub-second at ANY
 *              account size — same cost profile as legacy V6.
 *
 *   index      the pinned message maps userId → entry. The V7 entry is
 *              compact ({format: 7, messageId, fileId of the sync doc,
 *              lsm: {segments, walOps}}); ref mode (pointer pin + gzipped
 *              index document) kicks in past the 4096-char budget exactly as
 *              in V6.
 *
 * IgnisDB mapping (github.com/buraksocial/IgnisDB):
 *   WAL            = the sync doc's `ops` (Telegram-durable) + the local
 *                    binary WalFile (dev/standalone crash recovery)
 *   MemTable       = the engine's SkipList (byte-budgeted)
 *   flush/seal     = MemTable → SSTable segment upload
 *   compaction     = full-merge of all segments (newest wins, TTL-expired
 *                    tombstones + collection drops folded), re-sharded
 *   hot cache      = the engine's TieredCache (LRU, byte-budgeted)
 *
 * This module is deliberately FREE of data-store imports (the store imports
 * IT for sync routing) — store access flows through the adapter registered
 * by data-store at init. Record types are imported TYPE-ONLY (erased).
 */

import { createHash } from 'node:crypto'
import {
  fetchAccountIndex,
  fetchAccountIndexAllowEmpty,
  fetchAccountManifest,
  pinAccountIndex,
  sendGzippedJsonDocument,
  deleteTelegramMessageQuiet,
  downloadJsonDocument,
  isV6Entry,
  isV7Entry,
  lastSeenPinMessageId,
  throttleYieldMs,
  V7_SEGMENT_MARKER,
  V7_SYNC_DOC_MARKER,
  type AccountEntryV6,
  type AccountEntryV7,
  type AccountIndex,
  type AccountManifest,
} from '@/lib/telegram'
import { mergeAccountManifests, asArray } from '@/lib/v7/legacy-merge'
import { perfCount } from '@/lib/perf'
import { fetchLegacyV6StateForMigration, clearLegacyV6PendingOps } from '@/lib/v7/legacy-chat'
import {
  compositeKey,
  encodeLiveRecord,
  shardSegmentEntries,
  COMPACTION_THRESHOLD,
  type LsmEngine,
  type LsmSegmentIo,
  type SegmentRef,
} from '@/lib/lsm/engine'
import { buildSSTable as buildSegment } from '@/lib/lsm/sstable'
import type { RecordEntry } from '@/lib/data-store'

// ─── Adapter (registered by data-store at init — no import cycle) ───────────

export interface V7StoreAdapter {
  /** Tombstone TTL (ms) — owned by data-store. */
  tombstoneTtlMs: number
  /** Full manifest for the account with records: [] (the "core"). */
  buildCoreManifest(userId: string): AccountManifest | null
  /** Full local state as a manifest (migration source: store.records ∪ engine). */
  buildFullManifest(userId: string): AccountManifest | null
  /** Fold a manifest's CORE into the store (records handled by the engine). */
  restoreCoreManifest(m: AccountManifest): { users: number; apiKeys: number; records: number; logs: number; files: number }
  /** Get-or-create the account's LSM engine. */
  engineFor(userId: string): LsmEngine | null
  /** Segment IO bound to the account's Telegram config (chat/bot overrides). */
  makeSegmentIo(userId: string): LsmSegmentIo | null
  /** Migration: drop the account's records from store.records (engine takes over). */
  purgeLocalRecords(userId: string): number
  /** The rev (messageId) this instance last confirmed durable, if any. */
  lastDurableRev(userId: string): number | undefined
  /** Record a confirmed-durable rev for the account. */
  noteDurable(userId: string, entry: AccountEntryV7): void
  /** Serverless freeze guard for background work (compaction / repair). */
  keepAlive(fn: () => Promise<unknown>): void
}

let adapter: V7StoreAdapter | null = null

export function registerV7StoreAdapter(a: V7StoreAdapter): void {
  adapter = a
}

// ─── Sync-doc shape ──────────────────────────────────────────────────────────

export interface V7SyncDoc {
  cloudkv: true
  kind: 'lsm-sync'
  version: 7
  userId: string
  /** The entry.messageId this doc was built on (rival-detection + ordering). */
  rev: number
  /** The message_id of the parent sync doc (0 = migration base). Chain token. */
  base?: number
  /** Recent ancestor doc ids (bounded): [parent, grandparent, …]. Lets a
   * clobbered writer prove its doc is NOT in the tip's ancestry with one
   * (cached) doc download instead of a chain walk. */
  chain?: number[]
  /** Core manifest (records: [] — the engine owns records). */
  core: AccountManifest
  /** Unsealed ops (the Telegram WAL — durability-invariant superset). */
  ops: Array<{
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
  }>
  /** Immutable segment refs, ascending seq. */
  segments: SegmentRef[]
  /** Per-collection live-record counters (bounded: collections are few). */
  counts: Record<string, number>
  /** Per-collection earliest record createdAt (UI display). */
  created: Record<string, string>
  /** Collection-level range drops (collection → delete ISO ts). */
  drops: Record<string, string>
}

// ─── Module state ────────────────────────────────────────────────────────────

/** The sync-doc fileId this instance last consumed (ours or a rival's). */
const lastSyncDocFileId = new Map<string, string>()
/** Content sha of the sync doc this instance last confirmed pinned. */
const lastSyncContentSha = new Map<string, string>()
/** Accounts this instance has fully hydrated (≥ once) at their current doc. */
const hydratedDoc = new Set<string>()

interface CachedDoc {
  json: unknown
  at: number
}
const docCache = new Map<string, CachedDoc>()
const DOC_CACHE_TTL_MS = 10 * 60_000
const DOC_CACHE_MAX = 48

/** Single-flight background compaction per account (outer rail task). */
const compactionInFlight = new Map<string, Promise<unknown>>()
/** Inner single-flight guard for the actual compaction run (like V6's
 * compactionRunning — separate from the outer rail task so both serverless
 * rails can reach the run without self-deadlocking on their own marker). */
const compactionRunning = new Set<string>()

const stats = {
  syncs: 0,
  seals: 0,
  compactions: 0,
  migrations: 0,
  rehydrates: 0,
  syncDocOnlyRehydrates: 0,
  lazyRehydrates: 0,
  lastError: null as string | null,
}

export function v7ChatStats() {
  return {
    ...stats,
    compactionInFlight: compactionInFlight.size,
    hydratedAccounts: hydratedDoc.size,
  }
}

function noteError(scope: string, err: unknown): void {
  stats.lastError = `${scope}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200)
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(() => r(), ms))

function docCacheGet<T>(fileId: string): T | null {
  const hit = docCache.get(fileId)
  if (!hit) return null
  if (Date.now() - hit.at > DOC_CACHE_TTL_MS) {
    docCache.delete(fileId)
    return null
  }
  return hit.json as T
}

function docCacheSet(fileId: string, json: unknown): void {
  if (docCache.size >= DOC_CACHE_MAX) {
    const oldest = docCache.keys().next()
    if (!oldest.done) docCache.delete(oldest.value)
  }
  docCache.set(fileId, { json, at: Date.now() })
}

/** Download + parse one immutable document (cached by fileId). */
async function fetchV7Doc<T>(fileId: string): Promise<T | null> {
  const hit = docCacheGet<T>(fileId)
  if (hit) return hit
  const text = await downloadJsonDocument(fileId)
  if (text === null) return null
  try {
    const json = JSON.parse(text) as T
    docCacheSet(fileId, json)
    return json
  } catch (err) {
    noteError('doc parse', err)
    return null
  }
}

// ─── Content sha (no-op sync short-circuit) ──────────────────────────────────

/**
 * Canonical sync-doc content sha: core (minus volatile exportedAt + append-
 * only logs) + ops + segment fileIds + counts + drops. Two builds of
 * unchanged state hash identically → the sync short-circuits instead of
 * re-pinning.
 */
function syncDocContentSha(doc: Pick<V7SyncDoc, 'core' | 'ops' | 'segments' | 'counts' | 'created' | 'drops'>): string {
  const { exportedAt: _e, logs: _l, ...coreRest } = doc.core as AccountManifest & {
    exportedAt?: unknown
    logs?: unknown
  }
  void _e
  void _l
  return createHash('sha256')
    .update(
      JSON.stringify({
        core: coreRest,
        ops: doc.ops,
        segments: doc.segments.map((s) => [s.seq, s.fileId, s.count]),
        counts: doc.counts,
        created: doc.created,
        drops: doc.drops,
      }),
      'utf8',
    )
    .digest('hex')
}

// ─── Entry builder ───────────────────────────────────────────────────────────

function buildEntry(
  userId: string,
  doc: V7SyncDoc,
  sent: { messageId: number; fileId: string; bytes: number },
  segments: SegmentRef[],
): AccountEntryV7 {
  const segBytes = segments.reduce((s, x) => s + x.bytes, 0)
  return {
    userId,
    format: 7,
    messageId: Math.max(sent.messageId, ...segments.map((s) => s.messageId), 0),
    // Chain tokens: the EXACT sync-doc message id + the parent doc id. The
    // blended `messageId` above stays for wire compat (lastDurableRev etc.),
    // but chain validation compares ONLY docId/base — never the blend.
    docId: sent.messageId,
    base: doc.base ?? 0,
    fileId: sent.fileId,
    bytes: segBytes + sent.bytes,
    recordCount: Object.values(doc.counts).reduce((s, n) => s + n, 0),
    updatedAt: new Date().toISOString(),
    lsm: { segments: segments.length, walOps: doc.ops.length },
  }
}

// ─── Consume a (rival or fresh) sync doc into the engine ─────────────────────

/**
 * Fold a sync doc into the local engine: reconcile the segment refs, restore
 * the counters + drops, and ingest the unsealed ops into the MemTable (THE
 * DURABILITY INVARIANT: ops not yet folded into a segment stay pending in
 * every instance that consumes them, until a seal + verified pin folds them).
 */
function consumeSyncDoc(userId: string, entry: AccountEntryV7, doc: V7SyncDoc, engine: LsmEngine): void {
  lastSyncDocFileId.set(userId, entry.fileId)
  const segments = asArray<SegmentRef>(doc.segments)
  engine.setSegments(segments)
  engine.setCollectionCounts(doc.counts)
  engine.setCollectionCreated(doc.created)
  engine.setDrops(doc.drops)
  engine.ingestRemoteOps(asArray<V7SyncDoc['ops'][number]>(doc.ops))
}

// ─── Chain validation (the write-clobber fix) ─────────────────────────────────
//
// THE BUG THIS CLOSES: two serverless instances that both fetched tip T0 and
// both pinned (A on T0, B on T0) produced two docs with the SAME parent. The
// last pin wins the slot — the loser's ops were silently dropped, yet BOTH
// writers' verifies passed (`cur.messageId >= sent.messageId` is monotone
// even across unrelated chains). Rig proof: 12 concurrent writes alternating
// across two instances → 12/12 durable:true → only 6/12 survived.
//
// THE CHECK: after pinning doc D (id = sent.messageId, built on parent P),
// read the tip. Durable success requires the tip's ancestry to CONTAIN D:
//   - tip is D itself, or
//   - tip.base === D (built directly on us), or
//   - tip.base > D AND D ∈ tip doc's chain (one cached doc download), or
//   - legacy tip (no chain fields — pre-upgrade writer): fall back to the old
//     monotone check (those writers only exist during the rollout window).
// Otherwise a rival clobbered us → the round LOOPS: consume the tip doc
// (merge-first) and re-pin the superset. The engine's unsealed-ops superset
// guarantees the repair loses nothing.
//
// The parent doc we consume gives us chain: parentDoc.chain + [parentDocId],
// capped, so our doc advertises its recent ancestry for the NEXT racer.

const CHAIN_MAX = 12

/** Build this doc's ancestry array from the parent doc we consumed. */
function childChain(parentDoc: V7SyncDoc | null, parentDocId: number): number[] {
  const inherited = parentDoc ? asArray<number>(parentDoc.chain) : []
  return [parentDocId, ...inherited].slice(0, CHAIN_MAX)
}

/**
 * Does the CURRENT tip entry provably include our just-pinned doc?
 * `tipDoc` (when available) is the tip's parsed sync doc (cached download).
 * Returns null when undecidable WITHOUT the tip doc (tip.base > ourDocId) —
 * the caller then fetches the doc and calls again.
 */
function chainIncludesTip(
  tip: AccountEntryV7,
  ourDocId: number,
  tipDoc: V7SyncDoc | null,
): boolean | null {
  // Legacy tip (pre-chain-fields entry): the old monotone acceptance. Only
  // upgrade-window tips hit this — once every writer emits docId/base, the
  // strict paths below govern.
  if (tip.docId === undefined && tip.base === undefined) {
    return tip.messageId >= ourDocId
  }
  if (tip.docId === ourDocId) return true // we ARE the tip
  if (tip.base === ourDocId) return true // built directly on us
  if (tip.base === undefined) return tip.messageId >= ourDocId
  if (tip.base < ourDocId) return false // built on an OLDER doc → clobbered
  if (tipDoc === null) return null // ambiguous: needs the tip doc
  // tip.base > ourDocId: the tip built on a doc NEWER than ours. We are in
  // the chain iff our doc is one of the tip's recent ancestors.
  const chain = asArray<number>(tipDoc.chain)
  const tipBase = tipDoc.base ?? tip.base
  return tipBase === ourDocId || chain.includes(ourDocId)
}

/**
 * Full async check: reads the tip entry, downloads the tip doc ONLY when the
 * cheap entry-level check is ambiguous, and answers whether our pinned doc is
 * in the tip's ancestry. Never throws (false = unverifiable → repair).
 */
async function tipIncludesOurDoc(
  userId: string,
  ourDocId: number,
): Promise<{ includes: boolean; tip: AccountEntryV7 | null }> {
  const verify = await fetchAccountIndex()
  const tip = verify?.accounts[userId]
  if (!verify || !tip || !isV7Entry(tip)) return { includes: false, tip: null }
  const cheap = chainIncludesTip(tip, ourDocId, null)
  if (cheap !== null) return { includes: cheap, tip }
  // Ambiguous (tip.base > ourDocId): download the tip doc (cached).
  const tipDoc = await fetchV7Doc<V7SyncDoc>(tip.fileId).catch(() => null)
  const resolved = chainIncludesTip(tip, ourDocId, tipDoc ?? null)
  return { includes: resolved === true, tip }
}

// ─── Rehydrate (read path) ───────────────────────────────────────────────────

export interface V7RehydrateResult {
  attempted: boolean
  users: number
  apiKeys: number
  records: number
  logs: number
  files: number
  error?: string
}

/**
 * Restore one account from its V7 entry. Fast path: when this instance has
 * already hydrated this exact sync doc (same fileId), only the doc is
 * fetched (cached — often zero downloads). Full path: the doc is consumed
 * and every segment is downloaded + parsed in parallel (bounded width), so a
 * cold rehydrate of a 100k-key account is a parallel wave of small downloads
 * — the RAM footprint stays bounded regardless (segments live in the
 * byte-budgeted parsed-segment LRU, not a full materialization).
 */
export async function rehydrateIgnisAccount(
  userId: string,
  entry: AccountEntryV7,
): Promise<V7RehydrateResult> {
  const a = adapter
  if (!a) return { attempted: false, users: 0, apiKeys: 0, records: 0, logs: 0, files: 0 }
  stats.rehydrates++
  try {
    // Fetch the sync doc FIRST and restore its CORE before touching the
    // engine: the core carries the user record, and the engine registry +
    // segment-IO resolution need the user present locally (dbUserId lookup).
    // (Restoring the core first also fixes the cold-instance auth path: the
    // API key itself lands in the store before any engine work.)
    const doc = await fetchV7Doc<V7SyncDoc>(entry.fileId)
    if (!doc) return { attempted: true, users: 0, apiKeys: 0, records: 0, logs: 0, files: 0, error: 'sync doc download failed' }
    const coreRestored = a.restoreCoreManifest(doc.core)

    const engine = a.engineFor(userId)
    if (!engine) return { attempted: true, ...coreRestored, records: 0, error: 'no engine' }
    const io = a.makeSegmentIo(userId)
    if (!io) return { attempted: true, ...coreRestored, records: 0, error: 'no segment io' }
    engine.bindIo(io)

    const known = hydratedDoc.has(userId) && lastSyncDocFileId.get(userId) === entry.fileId
    consumeSyncDoc(userId, entry, doc, engine)

    if (!known) {
      // LAZY segments (perf overhaul): point reads load ONLY the one segment
      // whose key range contains the composite (engine.get read-through);
      // scans/lists load transiently with bounded parallelism inside
      // engine.scan. Eagerly loading EVERY segment on every cold boot made a
      // cold point-GET pay N segment downloads (measured: 3.3s first GET in
      // production) — the ops in the sync doc cover recent writes already.
      stats.lazyRehydrates++
    } else {
      stats.syncDocOnlyRehydrates++
    }
    hydratedDoc.add(userId)
    a.noteDurable(userId, entry)
    lastSyncContentSha.set(userId, syncDocContentSha(doc))
    return { attempted: true, ...coreRestored, records: engine.recordCount() }
  } catch (err) {
    noteError('rehydrate', err)
    return {
      attempted: true,
      users: 0,
      apiKeys: 0,
      records: 0,
      logs: 0,
      files: 0,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

// ─── Migration: V4 / V6 → V7 ─────────────────────────────────────────────────

/**
 * Build the V7 base for an account whose entry is not yet format 7 (V4, V6,
 * or a brand-new account). Converges local memory with the durable state
 * (never clobbers), seeds the LSM segments from the merged records, uploads
 * the core-only sync doc, pins, verifies, purges the account's records from
 * store.records (the engine owns them now) and best-effort deletes the old
 * V4/V6 documents.
 */
async function migrateToV7(
  userId: string,
  idx: AccountIndex,
  entry: unknown,
  engine: LsmEngine,
  io: LsmSegmentIo,
): Promise<AccountEntryV7 | null> {
  const a = adapter
  if (!a) return null

  // 1. Local full state (store.records — restored by the auth/rehydrate path
  //    or holding this instance's fresh writes).
  const local = a.buildFullManifest(userId)
  if (!local) return null

  // 2. Converge with the durable remote state (V6 or V4) — never clobber.
  let merged = local
  if (entry && isV6Entry(entry)) {
    const legacyState = await fetchLegacyV6StateForMigration(entry as AccountEntryV6)
    if (!legacyState) return null
    merged = mergeAccountManifests(local, legacyState.manifest, a.tombstoneTtlMs)
  } else if (entry) {
    const v4 = await fetchAccountManifest((entry as { fileId: string }).fileId)
    if (!v4) return null
    merged = mergeAccountManifests(local, v4, a.tombstoneTtlMs)
  }
  a.restoreCoreManifest(merged)

  // 3. Seed the LSM base: merged records → sorted SSTable segments.
  const records = asArray<RecordEntry>(merged.records)
  const entries = records
    .map((r) => ({ key: compositeKey(r.collection, r.key), value: encodeLiveRecord(r) }))
    .sort((x, y) => Buffer.compare(x.key, y.key))
  const shards = shardSegmentEntries(entries)
  const refs: SegmentRef[] = []
  let seq = 1
  for (const shard of shards) {
    const raw = buildSegment(shard)
    const sent = await io.uploadSegment(raw, `migrate-${seq}`)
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
    seq++
  }
  const counts: Record<string, number> = {}
  const created: Record<string, string> = {}
  for (const r of records) {
    counts[r.collection] = (counts[r.collection] ?? 0) + 1
    const prev = created[r.collection]
    if (!prev || r.createdAt < prev) created[r.collection] = r.createdAt
  }
  engine.setSegments(refs)
  engine.setCollectionCounts(counts)
  engine.setCollectionCreated(created)
  engine.setDrops({})
  // The MemTable stays empty: every record is folded into the segments.

  // 4. Core-only sync doc + pin + verify.
  const core = a.buildCoreManifest(userId)
  if (!core) return null
  const doc: V7SyncDoc = {
    cloudkv: true,
    kind: 'lsm-sync',
    version: 7,
    userId,
    rev: 0,
    // Migration base: no parent doc — the chain starts here.
    base: 0,
    chain: [],
    core,
    ops: [],
    segments: refs,
    counts,
    created,
    drops: {},
  }
  const sent = await sendGzippedJsonDocument(
    JSON.stringify(doc),
    `onyxbase-v7-${userId}-sync.json.gz`,
    V7_SYNC_DOC_MARKER,
  )
  if (!sent) return null
  const newEntry = buildEntry(userId, doc, sent, refs)
  const idx2: AccountIndex = {
    ...idx,
    version: 7,
    accounts: { ...idx.accounts, [userId]: newEntry },
    exportedAt: new Date().toISOString(),
  }
  const pinned = await pinAccountIndex(idx2, undefined, undefined, undefined, {
    assumePinnedMessageId: lastSeenPinMessageId() ?? undefined,
  })
  if (!pinned) return null
  // Chain-validated verify (a rival that pinned during the migration must
  // not silently drop the migrated base — the re-loop belongs to the caller).
  const { includes, tip: cur } = await tipIncludesOurDoc(userId, sent.messageId)
  if (!includes || !cur) return null

  // 5. Success: the engine owns the records — purge them from store.records
  //    and drop any V6 pending ops (their content is folded into segments).
  a.purgeLocalRecords(userId)
  clearLegacyV6PendingOps(userId)
  docCacheSet(sent.fileId, doc)
  hydratedDoc.add(userId)
  lastSyncDocFileId.set(userId, cur.fileId)
  lastSyncContentSha.set(userId, syncDocContentSha(doc))
  a.noteDurable(userId, cur)
  stats.migrations++

  // 6. Best-effort cleanup of the superseded V4/V6 docs (AFTER the pin).
  //    QUIET deletes: a cleanup 429 must never arm the throttle window that
  //    the account's next real write then waits out (cleanup-poison cascade
  //    — see deleteTelegramMessageQuiet).
  if (entry && isV6Entry(entry)) {
    const prev = entry as AccountEntryV6
    for (const c of prev.base.chunks) void deleteTelegramMessageQuiet(c.messageId).catch(() => {})
    if (prev.delta) void deleteTelegramMessageQuiet(prev.delta.messageId).catch(() => {})
  } else if (entry) {
    void deleteTelegramMessageQuiet((entry as { messageId: number }).messageId).catch(() => {})
  }
  return cur
}

// ─── Sync (write path) ───────────────────────────────────────────────────────

export interface V7SyncOpts {
  /** False when called from a repair — repairs must not schedule repairs. */
  scheduleRepair?: boolean
}

/**
 * Make an account's durable state include this instance's writes — the V7
 * 'Ignis' fast path. Typical cost: ONE small sync-doc upload + ONE index
 * edit + verification (~4 small Bot API calls, sub-second at any account
 * size). When the MemTable crossed its ceiling the sync first SEALs it into
 * immutable segments (bounded: ≤ 2000 ops / 2 MB → a few small uploads);
 * when the segment count crossed the compaction threshold a background
 * compaction (both serverless rails, like V6) folds them.
 */
export async function syncIgnisAccount(
  userId: string,
  opts: V7SyncOpts = {},
): Promise<AccountEntryV7 | null> {
  const a = adapter
  if (!a) return null

  // THROTTLE-AWARE WRITE PATH (the "creation broken" fix). A live Telegram
  // 429 window is usually SHORT (per-chat limits: retry_after 1-5s is the
  // common case). The old insta-fail (return null the moment throttleYieldMs()
  // was positive) turned every throttled write into durable:false + a
  // vanished creation the moment ANY 429 landed — and the client's 12s-sleep
  // retry loop turned that into the 60s+ UX. Instead: WAIT OUT the window,
  // bounded (≤8s). Past the bound, fail honestly (durable:false) and let the
  // failure backstop + client retry own the recovery. Calling into a live
  // throttle window re-violates and extends it, so the wait is the only
  // correct move — never a retry.
  const waitMs = Math.min(throttleYieldMs(), 8_000)
  if (waitMs > 0) {
    perfCount('sync:throttleWait')
    await sleep(waitMs)
    // Still throttled past the bound (a long breaker cooldown or a big
    // retry_after) — give up honestly, never hammer through it.
    if (throttleYieldMs() > 0) return null
  }

  // 3 attempts: a contested round (rival pinned between our fetch and our
  // pin) needs fetch→merge→re-pin, and a second rival can extend that once.
  // Beyond 3 the postVerifyCheck backstop (chain-validated) owns the repair.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(1500 + Math.random() * 1500)

    // Allow-empty: a chat with NO pin yet is a fresh install — the migration
    // branch below pins the very first index. Null (unreadable / foreign
    // pin) still aborts the attempt (anti-clobber).
    const idx = await fetchAccountIndexAllowEmpty()
    if (!idx) continue

    const entry = idx.accounts[userId]

    // ── Migration: V4 / V6 / brand-new account → build the V7 base.
    if (!entry || !isV7Entry(entry)) {
      const engine = a.engineFor(userId)
      const io = a.makeSegmentIo(userId)
      if (!engine || !io) return null
      engine.bindIo(io)
      const migrated = await migrateToV7(userId, idx, entry, engine, io)
      if (migrated) return migrated
      continue
    }

    // ── V7 fast path.
    const engine = a.engineFor(userId)
    if (!engine) return null
    const io = a.makeSegmentIo(userId)
    if (!io) return null
    engine.bindIo(io)

    // Rival sync doc: fetch + consume ONLY when the tip doc is one we
    // haven't already consumed (single-writer fast path skips this download).
    // The consumed doc ALSO gives us the parent chain we advertise on our
    // next doc (chain validation: the write-clobber fix).
    let parentDoc: V7SyncDoc | null = null
    const parentDocId = entry.docId ?? entry.messageId
    if (entry.fileId !== lastSyncDocFileId.get(userId)) {
      const remoteDoc = await fetchV7Doc<V7SyncDoc>(entry.fileId)
      if (!remoteDoc) continue // unreadable — fail the attempt, never clobber
      consumeSyncDoc(userId, entry, remoteDoc, engine)
      hydratedDoc.delete(userId) // remote segments may not be loaded here
      parentDoc = remoteDoc
    } else if (parentDocId > 0) {
      // Tip is our OWN last doc — reuse it from the doc cache (zero RTT) so
      // our child chain inherits the full ancestry.
      parentDoc = docCacheGet<V7SyncDoc>(entry.fileId)
    }

    // ── Seal when the MemTable crossed its ceiling (bounded upload).
    let sealedRefs: SegmentRef[] | null = null
    if (engine.needsSeal()) {
      sealedRefs = await engine.seal(io)
      if (sealedRefs === null) continue // seal failed — the retry re-runs it
      stats.seals++
    }

    // Content short-circuit: nothing pending, no fresh seal, tip is ours,
    // core unchanged — the durable state already equals local memory.
    const core = a.buildCoreManifest(userId)
    if (!core) return null
    const ops = engine.unsealedOps()
    const segments = sealedRefs ? [...engine.segments, ...sealedRefs] : engine.segments
    if (
      sealedRefs === null &&
      ops.length === 0 &&
      entry.messageId === a.lastDurableRev(userId) &&
      lastSyncContentSha.get(userId) === syncDocContentSha({ core, ops: [], segments, counts: engine.collectionCountsView(), created: engine.collectionCreatedView(), drops: engine.dropsMap })
    ) {
      hydratedDoc.add(userId)
      return entry
    }

    // Upload the sync doc (ops + segment refs + counters + drops + core).
    // base/chain: the CHAIN TOKENS — every consumer of the tip can prove
    // whether a rival's doc was folded in or silently clobbered.
    const doc: V7SyncDoc = {
      cloudkv: true,
      kind: 'lsm-sync',
      version: 7,
      userId,
      rev: entry.messageId,
      base: parentDocId,
      chain: childChain(parentDoc, parentDocId),
      core,
      ops,
      segments,
      counts: engine.collectionCountsView(),
      created: engine.collectionCreatedView(),
      drops: engine.dropsMap,
    }
    const sent = await sendGzippedJsonDocument(
      JSON.stringify(doc),
      `onyxbase-v7-${userId}-sync.json.gz`,
      V7_SYNC_DOC_MARKER,
    )
    if (!sent) {
      // The seal's uploaded segment docs are unreferenced orphans (harmless)
      // and the immutable MemTable keeps its ops pending — nothing is lost.
      continue
    }

    const newEntry = buildEntry(userId, doc, sent, segments)
    const idx2: AccountIndex = {
      ...idx,
      version: 7,
      accounts: { ...idx.accounts, [userId]: newEntry },
      exportedAt: new Date().toISOString(),
    }
    const pinned = await pinAccountIndex(idx2, undefined, undefined, undefined, {
      assumePinnedMessageId: lastSeenPinMessageId() ?? undefined,
    })
    if (!pinned) continue

    // Verify (CHAIN-VALIDATED): our pinned doc must be in the tip's
    // ancestry. The old `cur.messageId >= sent.messageId` check passed even
    // when a rival pinned on an OLDER base — silently dropping our ops (rig
    // proof: 12 durable:true writes, 6 lost). On chain failure we LOOP:
    // the re-fetch consumes the rival doc (merge-first) and the re-pin
    // uploads the superset — nothing is lost.
    const { includes, tip: cur } = await tipIncludesOurDoc(userId, sent.messageId)
    if (includes && cur) {
      if (sealedRefs) engine.sealConfirmed(sealedRefs)
      docCacheSet(sent.fileId, doc)
      hydratedDoc.add(userId)
      a.noteDurable(userId, cur)
      lastSyncDocFileId.set(userId, cur.fileId)
      lastSyncContentSha.set(userId, syncDocContentSha(doc))
      stats.syncs++
      // Best-effort QUIET cleanup of the superseded sync doc (AFTER the
      // verify — its ops are a subset of our pinned doc by the durability
      // invariant). Delete by the EXACT doc message id — entry.messageId is a
      // BLENDED max(doc, segments) that can point at a LIVE segment message.
      // QUIET: a cleanup 429 must never arm the throttle window the next
      // write waits out (cleanup-poison cascade).
      const oldDocId = entry.docId
      if (oldDocId && oldDocId !== sent.messageId) {
        void deleteTelegramMessageQuiet(oldDocId).catch(() => {})
      }
      // Segment count crossed the compaction threshold → fold in the
      // background (both serverless rails — exactly like V6).
      if (cur.lsm.segments >= COMPACTION_THRESHOLD) {
        compactIgnisAccountInBackground(userId)
      }
      if (opts.scheduleRepair !== false) {
        a.keepAlive(() => postVerifyCheck(userId, sent.messageId))
      }
      return cur
    }
    // Lost the pin race (or unverifiable) — retry with a fresh fetch-merge.
    // The unconfirmed sealed refs + ops stay pending (superset) — nothing is
    // lost. A clobber-detected round counts as an attempt; the sleep spaces
    // rivals so their postVerifyChecks converge instead of ping-ponging.
  }
  return null
}

// ─── Background compaction (both serverless rails, like V6) ──────────────────

/**
 * The actual compaction run: converge the engine with the durable tip, merge
 * ALL segments (newest wins, TTL-expired tombstones + drops folded), upload
 * the re-sharded base, pin the sync doc with the new refs, then delete the
 * superseded segment docs AFTER the pin.
 */
async function runCompactionOnce(userId: string): Promise<boolean> {
  const a = adapter
  if (!a) return false
  if (compactionRunning.has(userId)) return true
  compactionRunning.add(userId)
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (throttleYieldMs() > 0) return true
      const idx = await fetchAccountIndex()
      if (!idx) continue
      const entry = idx.accounts[userId]
      if (!entry || !isV7Entry(entry)) return true
      const engine = a.engineFor(userId)
      if (!engine) return true
      const io = a.makeSegmentIo(userId)
      if (!io) return true
      engine.bindIo(io)

      // Converge with the tip doc first (rival ops must survive the merge).
      let compactParentDoc: V7SyncDoc | null = null
      const compactParentDocId = entry.docId ?? entry.messageId
      if (entry.fileId !== lastSyncDocFileId.get(userId)) {
        const remoteDoc = await fetchV7Doc<V7SyncDoc>(entry.fileId)
        if (!remoteDoc) continue
        consumeSyncDoc(userId, entry, remoteDoc, engine)
        compactParentDoc = remoteDoc
      } else {
        compactParentDoc = docCacheGet<V7SyncDoc>(entry.fileId)
      }

      const refs = await engine.compact(io)
      if (refs === null) continue
      const core = a.buildCoreManifest(userId)
      if (!core) return true
      // Compacted view: the compaction's snapshot swapped for the new refs
      // (seals that landed mid-compaction stay referenced — never wholesale
      // replaced; the engine's compactConfirmed performs the same swap).
      const segmentsView = engine.compactedViewForPin(refs)
      const doc: V7SyncDoc = {
        cloudkv: true,
        kind: 'lsm-sync',
        version: 7,
        userId,
        rev: entry.messageId,
        base: compactParentDocId,
        chain: childChain(compactParentDoc, compactParentDocId),
        core,
        ops: engine.unsealedOps(),
        segments: segmentsView,
        counts: engine.collectionCountsView(),
        created: engine.collectionCreatedView(),
        drops: engine.dropsMap,
      }
      const sent = await sendGzippedJsonDocument(
        JSON.stringify(doc),
        `onyxbase-v7-${userId}-sync.json.gz`,
        V7_SYNC_DOC_MARKER,
      )
      if (!sent) continue
      const newEntry = buildEntry(userId, doc, sent, segmentsView)
      const idx2: AccountIndex = {
        ...idx,
        version: 7,
        accounts: { ...idx.accounts, [userId]: newEntry },
        exportedAt: new Date().toISOString(),
      }
      const pinned = await pinAccountIndex(idx2, undefined, undefined, undefined, {
        assumePinnedMessageId: lastSeenPinMessageId() ?? undefined,
      })
      if (!pinned) continue
      // Chain-validated verify: the compaction's doc must be in the tip's
      // ancestry (same rule as the write path — a rival that pinned on an
      // older base would otherwise silently drop the compaction result).
      const { includes, tip: cur } = await tipIncludesOurDoc(userId, sent.messageId)
      if (!includes || !cur) continue

      // Capture the superseded snapshot BEFORE compactConfirmed clears it.
      const replacedRefs = engine.compactSnapshot()
      engine.compactConfirmed(refs)
      docCacheSet(sent.fileId, doc)
      hydratedDoc.add(userId)
      lastSyncDocFileId.set(userId, cur.fileId)
      lastSyncContentSha.set(userId, syncDocContentSha(doc))
      a.noteDurable(userId, cur)
      stats.compactions++

      // Best-effort QUIET cleanup of EXACTLY the superseded snapshot docs
      // (AFTER the pin) — never segments sealed while the compaction uploaded.
      // QUIET for the same cleanup-poison reason as the write path.
      const kept = new Set(refs.map((r) => r.fileId))
      for (const s of replacedRefs) {
        if (!kept.has(s.fileId)) void deleteTelegramMessageQuiet(s.messageId).catch(() => {})
      }
      // And the superseded sync doc (its ops/segments are all folded now).
      // Delete by the EXACT doc message id — never the blended entry id.
      const oldDocId = entry.docId
      if (oldDocId && oldDocId !== sent.messageId) {
        void deleteTelegramMessageQuiet(oldDocId).catch(() => {})
      }
      return true
    }
    return false
  } catch (err) {
    noteError('bg compaction', err)
    return false
  } finally {
    compactionRunning.delete(userId)
  }
}

/**
 * Full background compaction. Runs on BOTH rails (whichever is alive):
 *   - detached task: dev processes + warm serverless instances
 *   - after() keepAlive registered at TRIGGER time (inside the request):
 *     registering after a sleep silently never ran on serverless (the V6
 *     lesson — compaction must be registered while still in-request).
 */
function compactIgnisAccountInBackground(userId: string): void {
  if (compactionInFlight.has(userId)) return
  const a = adapter
  if (!a) return
  // Rail 1: detached (fires ~2.5s later on any still-running instance).
  const task = (async () => {
    try {
      await sleep(2500) // let the triggering request finish first
      await runCompactionOnce(userId)
    } catch (err) {
      noteError('bg compaction rail', err)
    }
  })()
  compactionInFlight.set(userId, task)
  // Rail 2: serverless freeze guard (registered while still in-request).
  a.keepAlive(() => runCompactionOnce(userId))
}

// ─── Post-verify convergence check (like V6) ─────────────────────────────────

/**
 * Post-verify convergence check (background): a rival instance can pin
 * between our fetch and our edit, silently reverting our entry. Seconds
 * later we re-check the tip: if our doc is no longer in the tip's ancestry
 * (CHAIN-VALIDATED — the old `cur.messageId >= expectedRev` check passed
 * even when the rival's doc was built on an older base and had silently
 * dropped our ops), re-run the sync from the engine (the MemTable still
 * holds anything not confirmed durable). `expectedDocId` is the EXACT
 * message id of the sync doc we pinned.
 */
async function postVerifyCheck(userId: string, expectedDocId: number): Promise<boolean> {
  try {
    console.log(`[v7] postVerifyCheck scheduled for ${userId} doc=${expectedDocId}`)
    await sleep(6000)
    for (let round = 0; round < 3; round++) {
      if (throttleYieldMs() > 0) return true // flood — the breaker owns the wait
      const { includes } = await tipIncludesOurDoc(userId, expectedDocId)
      console.log(`[v7] postVerifyCheck ${userId} doc=${expectedDocId} round=${round} includes=${includes}`)
      if (includes) return true
      const re = await syncIgnisAccount(userId, { scheduleRepair: false })
      if (re) return true
      await sleep(8000)
    }
    return false
  } catch (err) {
    noteError('postVerify', err)
    return false
  }
}

// ─── Observability ───────────────────────────────────────────────────────────

/** Test/observability hook: is a background compaction running? */
export function v7CompactionInFlight(userId: string): boolean {
  return compactionInFlight.has(userId)
}
