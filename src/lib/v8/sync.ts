/**
 * OnyxBase — V8 'Fusion' sync: the write-and-replace Telegram flush.
 *
 * One shared engine for the website, the REST API and the Telegram bot:
 * every durable write flows through syncV8Account, and every cold reader
 * flows through rehydrateV8Account — both operate on the SAME V8FusionEngine
 * instances, so changes made through any interface appear immediately in
 * every other interface (per-instance instantly, cross-instance on the next
 * rev recheck).
 *
 * THE WRITE PATH (truthful durability — an API response carries
 * durable:true only after all of this):
 *
 *   1. Throttle-aware wait (bounded ≤ 8s; honest bail past the bound).
 *   2. Fetch the pinned account index fresh (the rev map — one getChat).
 *   3. Reconcile: install remote collection refs that are newer than ours
 *      (lazy — no downloads); mirror remote drops (resurrection guard).
 *      No downloads on the single-writer fast path.
 *   4. Rewrite ONLY the collections with pending writes: each affected
 *      shard file is uploaded as a new immutable document (gzipped JSON
 *      text — nearly instant for 100-300KB), keeping every other shard,
 *      collection and account untouched.
 *   5. Pin the new index entry (editMessageText on the pinned message —
 *      atomic pointer swap; ref-mode for large indexes).
 *   6. Verify: re-fetch the pin and confirm OUR refs are the ones it now
 *      carries. A rival that pinned between our steps is detected (our
 *      refs missing) and we LOOP: reconcile pulls the rival's state, our
 *      still-pending ops are merged on top, the superset is re-uploaded —
 *      no write is ever lost.
 *   7. On confirm: fold the durable base into the engine, clear the pending
 *      overlay, quietly delete superseded documents (bounded, never on
 *      the critical path of the next write).
 *
 * Migration: V4 / V6 / V7 accounts migrate to the Fusion layout on their
 * first write (exactly the lazy pattern V6→V7 used). The migration drains
 * the account's full local state (V7 engine scan ∪ store records ∪
 * manifest records), uploads the collection files, pins the format-8
 * entry, and only then swaps the engine. Old documents are left in the
 * chat as a rollback backup (best-effort quiet cleanup of the superseded
 * V7 sync doc only).
 */

import {
  fetchAccountIndex,
  fetchAccountIndexAllowEmpty,
  pinAccountIndex,
  lastSeenPinMessageId,
  sendGzippedJsonDocument,
  downloadJsonDocument,
  manifestContentSha,
  throttleYieldMs,
  isV8Entry,
  V8_COLLECTION_MARKER,
  V8_CORE_MARKER,
  type AccountIndex,
  type AccountManifest,
  type AccountEntry,
  type AccountEntryV8,
  type V8CollectionRef,
  type V8ShardRef,
} from '@/lib/telegram'
import { perfCount } from '@/lib/perf'
import type { V8FusionEngine, V8DocIo, V8CollectionDocEntry, V8PendingFold } from '@/lib/v8/engine'
import type { RecordEntry } from '@/lib/data-store'

// ─── Adapter (registered by data-store at init — no import cycle) ───────────

export interface V8StoreAdapter {
  /** Full manifest for the account with records: [] (the "core" doc source). */
  buildCoreManifest(userId: string): AccountManifest | null
  /** Fold a manifest's CORE into the store (records handled by the engine). */
  restoreCoreManifest(m: AccountManifest): { users: number; apiKeys: number; records: number; logs: number; files: number }
  /** Get-or-create the account's V8 Fusion engine. */
  engineForV8(userId: string): V8FusionEngine | null
  /** Document IO bound to the account's Telegram config. */
  makeDocIo(userId: string): V8DocIo | null
  /** Full record set (migration source: V7 engine scan ∪ store.records). */
  collectMigrationRecords(userId: string): Promise<RecordEntry[]>
  /** True when store.records still holds rows for this account (legacy path). */
  hasLegacyLocalState(userId: string): boolean
  /** Drop the account's legacy (V7) engine after a confirmed migration. */
  disposeLegacyEngine(userId: string): void
  /** Migration: drop the account's records from store.records. */
  purgeLocalRecords(userId: string): number
  /** The rev (messageId) this instance last confirmed durable, if any. */
  lastDurableRev(userId: string): number | undefined
  /** Record a confirmed-durable entry for the account. */
  noteDurableV8(userId: string, entry: AccountEntryV8): void
  /** Serverless freeze guard for background work. */
  keepAlive(fn: () => Promise<unknown>): void
  /** Arm another debounced sync round (late writes survived a commit). */
  rescheduleSync(userId: string): void
}

let adapter: V8StoreAdapter | null = null

export function registerV8StoreAdapter(a: V8StoreAdapter): void {
  adapter = a
}

// ─── Module state ───────────────────────────────────────────────────────────

const stats = {
  syncs: 0,
  migrations: 0,
  rehydrates: 0,
  shardUploads: 0,
  verifyRetries: 0,
  cleanupDeletes: 0,
  lastError: null as string | null,
}

export function v8SyncStats() {
  return { ...stats }
}

function noteError(scope: string, err: unknown): void {
  stats.lastError = `${scope}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200)
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(() => r(), ms))

interface CachedDoc {
  text: string
  at: number
}
const docCache = new Map<string, CachedDoc>()
const DOC_CACHE_TTL_MS = 5 * 60_000
const DOC_CACHE_MAX = 64

function docCacheGet(fileId: string): string | null {
  const hit = docCache.get(fileId)
  if (!hit) return null
  if (Date.now() - hit.at > DOC_CACHE_TTL_MS) {
    docCache.delete(fileId)
    return null
  }
  return hit.text
}

function docCacheSet(fileId: string, text: string): void {
  if (docCache.size >= DOC_CACHE_MAX) {
    const oldest = docCache.keys().next()
    if (!oldest.done) docCache.delete(oldest.value)
  }
  docCache.set(fileId, { text, at: Date.now() })
}

/**
 * Shard-upload concurrency (PRD §3C: bounded concurrency, respect rate
 * limits). Telegram's Bot API comfortably serves parallel sendDocument to
 * the same chat well past 4 in flight; the hard-coded 4 made a 64-shard
 * flush take 16 sequential 250ms waves ≈ 4s of pure wave time — the
 * single biggest term in the 1M-key bulk load. 12 keeps each wave ≤ ~6
 * concurrent uploads (safe under Telegram's per-chat send limits), and the
 * env override lets operators tune per deployment (local Bot API servers
 * can take much more).
 */
const SHARD_UPLOAD_CONCURRENCY = Math.max(1, Math.min(32, Number(process.env.V8_UPLOAD_CONCURRENCY ?? 12)))

/** Bounded parallel map runner. */
async function mapBounded<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker()))
  return out
}

/** Superseded-document cleanup queue (bounded drains — quiet deletes only). */
const cleanupQueue = new Map<string, number[]>()
const CLEANUP_PER_ROUND = 8

function queueCleanup(userId: string, messageIds: number[]): void {
  if (messageIds.length === 0) return
  const cur = cleanupQueue.get(userId) ?? []
  for (const id of messageIds) if (id > 0) cur.push(id)
  cleanupQueue.set(userId, cur.slice(-256))
}

function drainCleanup(userId: string, io: V8DocIo): void {
  const ids = cleanupQueue.get(userId)
  if (!ids || ids.length === 0) return
  const batch = ids.slice(0, CLEANUP_PER_ROUND)
  for (const id of batch) {
    // V8DocIo carries the chat binding; the quiet delete never arms throttles.
    void io.deleteDocQuiet?.(id)
  }
  cleanupQueue.set(userId, ids.slice(batch.length))
}

// ─── Reconciliation (rev map → local refs; no downloads on the fast path) ───

/**
 * Install remote collection refs that differ from ours. Downloads are LAZY:
 * the refs are pointers, and only a collection about to be rewritten (or
 * read) materializes its files — so the single-writer fast path does ZERO
 * document downloads. Remote collections absent locally (clean, no pending)
 * mirror as drops — the cross-instance resurrection guard.
 */
function reconcileRevs(eng: V8FusionEngine, entry: AccountEntryV8): void {
  const remote = entry.collections ?? {}
  for (const [name, cref] of Object.entries(remote)) {
    if (eng.hasCollectionAtRev(name, cref.rev)) continue
    const local = eng.durableRef(name)
    // Local refs NEWER than the pin (a clobbered pin): keep ours — the next
    // flush of that collection repairs the index from local durable state.
    if (local && local.rev > cref.rev) continue
    eng.setDurableCollection(name, null, cref)
  }
  for (const name of eng.collectionNamesView()) {
    if (!(name in remote)) eng.mirrorRemoteDrop(name)
  }
}

// ─── The sync (write path) ──────────────────────────────────────────────────

export interface V8SyncOpts {
  /** Accepted for interface parity; the internal retry loop owns repairs. */
  scheduleRepair?: boolean
}

/**
 * Make an account's durable state include this instance's writes — the V8
 * Fusion flush. Typical cost: ONE getChat + ONE shard-document upload per
 * dirty collection + ONE pin edit + ONE verify getChat (sub-second for
 * small collections; 1-3s for very large rewrites, never touching
 * unrelated collections).
 */
export async function syncV8Account(userId: string, opts: V8SyncOpts = {}): Promise<AccountEntryV8 | null> {
  const a = adapter
  if (!a) return null
  void opts

  // THROTTLE-AWARE WRITE PATH — identical discipline to V7: wait out a live
  // 429 window (bounded ≤ 8s), never hammer through it.
  const waitMs = Math.min(throttleYieldMs(), 8_000)
  if (waitMs > 0) {
    perfCount('sync:throttleWait')
    await sleep(waitMs)
    if (throttleYieldMs() > 0) return null
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      stats.verifyRetries++
      await sleep(1200 + Math.random() * 800)
    }

    const idx = await fetchAccountIndexAllowEmpty()
    if (!idx) continue
    const entry = idx.accounts[userId]

    const eng = a.engineForV8(userId)
    if (!eng) return null
    const io = a.makeDocIo(userId)
    if (!io) return null
    eng.bindIo(io)

    // ── Migration: V4 / V6 / V7 / brand-new account → build the Fusion base.
    if (!entry || !isV8Entry(entry)) {
      const migrated = await migrateToV8(userId, idx, entry, eng, io, a)
      if (migrated) return migrated
      continue
    }

    // ── Reconcile remote revs (no downloads on the single-writer path).
    reconcileRevs(eng, entry)

    // ── Fold legacy store.rows (a cold-instance write that landed on the
    //    legacy path before the engine existed) into the engine — closes the
    //    cold-write transition hole: every record ever handed to the sync
    //    funnel becomes engine state and therefore flushes durably.
    if (a.hasLegacyLocalState(userId)) {
      const legacy = await a.collectMigrationRecords(userId)
      for (const r of legacy) eng.put(r)
      a.purgeLocalRecords(userId)
    }

    // ── Short-circuit: nothing pending, core unchanged, tip already ours.
    const core = a.buildCoreManifest(userId)
    if (!core) return null
    const coreSha = manifestContentSha(core)
    const dirty = eng.pendingCollections()
    const coreDirty = entry.core.sha !== coreSha
    if (dirty.length === 0 && !coreDirty && entry.messageId === a.lastDurableRev(userId)) {
      return entry
    }

    // ── Rewrite the dirty collections (upload the affected shard files).
    const newCollections: Record<string, V8CollectionRef> = { ...entry.collections }
    const newDrops: string[] = []
    /** [name, uploaded refs, confirmed entry map, fold, superseded message ids] */
    const confirmed: Array<{ name: string; ref: V8CollectionRef; entries: Map<string, RecordEntry>; fold: V8PendingFold; oldMessageIds: number[] }> = []
    let failed = false

    for (const name of dirty) {
      const local = eng.durableRef(name)
      if (local === null) {
        // Unknown collection with no state — nothing to flush (was rehydrated away).
        continue
      }
      const built = await eng.buildShardDocs(name)
      if (!built) {
        failed = true
        break // unreadable base — fail the attempt honestly, never overwrite
      }
      // V2 change-only upload: shards whose serialized content is UNCHANGED
      // since the last confirmed flush keep their durable refs — no
      // re-upload, no re-delete. A single-key write uploads exactly ONE
      // shard document instead of the whole collection; large tables stop
      // paying O(collection) bytes per write.
      const localByIndex = new Map<number, V8ShardRef>()
      for (const s of local.shards ?? []) localByIndex.set(s.i, s)
      const needUpload = built.docs.filter((d) => !(d.unchanged && localByIndex.has(d.i)))
      const uploadedRefs = await mapBounded(needUpload, SHARD_UPLOAD_CONCURRENCY, async (d) =>
        io.uploadDoc(d.json, collectionFileName(userId, name, d.i, built.newN), collectionCaption(userId, name, d.i, built.newN)),
      )
      if (uploadedRefs.some((r) => r === null)) {
        failed = true
        break // upload failed — orphaned docs are harmless; the retry re-runs
      }
      stats.shardUploads += uploadedRefs.length
      let upCursor = 0
      const shardRefs: V8ShardRef[] = built.docs.map((d) => {
        const reused = d.unchanged ? localByIndex.get(d.i) : undefined
        if (reused) {
          return { i: d.i, fileId: reused.fileId, messageId: reused.messageId, bytes: reused.bytes, count: d.entries.length }
        }
        const r = uploadedRefs[upCursor++]!
        return { i: d.i, fileId: r.fileId, messageId: r.messageId, bytes: r.bytes, count: d.entries.length }
      })
      const now = new Date().toISOString()
      // Cleanup: only the messages we actually REPLACED (unchanged shards
      // keep their live Telegram documents — they are still referenced).
      const replacedIndexes = new Set(needUpload.map((d) => d.i))
      const oldShardMessageIds = (entry.collections?.[name]?.shards ?? local.shards ?? [])
        .filter((s) => replacedIndexes.has(s.i))
        .map((s) => s.messageId)
      if (eng.isPendingDrop?.(name)) {
        // Collection deleted: remove from the index; files quietly cleaned.
        delete newCollections[name]
        newDrops.push(name)
        queueCleanup(userId, oldShardMessageIds)
        continue
      }
      const ref: V8CollectionRef = {
        rev: Math.max(0, ...shardRefs.map((s) => s.messageId)),
        count: built.entries.size,
        bytes: shardRefs.reduce((s, x) => s + x.bytes, 0),
        shards: shardRefs,
        created: entry.collections?.[name]?.created ?? eng.durableRef(name)?.created,
        updatedAt: now,
      }
      newCollections[name] = ref
      confirmed.push({ name, ref, entries: built.entries, fold: built.fold, oldMessageIds: oldShardMessageIds })
    }
    if (failed) continue

    // ── Core (identity) document — only when it changed.
    let coreSent: { fileId: string; messageId: number; bytes: number } | null = null
    if (coreDirty || !entry.core?.fileId) {
      coreSent = await io.uploadDoc(JSON.stringify(core), coreFileName(userId), coreCaption(userId))
      if (!coreSent) continue
    }

    // ── Pin the new entry (atomic pointer swap).
    let recordCount = 0
    let totalBytes = coreSent?.bytes ?? entry.core.bytes
    let shardTotal = 0
    for (const [, cref] of Object.entries(newCollections)) {
      recordCount += cref.count
      totalBytes += cref.bytes
      shardTotal += cref.shards.length
    }
    const drops = dedupe([...(entry.drops ?? []), ...newDrops]).slice(-32)
    const newEntry: AccountEntryV8 = {
      userId,
      format: 8,
      messageId: Math.max(coreSent?.messageId ?? 0, ...Object.values(newCollections).map((c) => c.rev), 0),
      core: {
        fileId: coreSent?.fileId ?? entry.core.fileId,
        messageId: coreSent?.messageId ?? entry.core.messageId,
        sha: coreDirty && coreSent ? coreSha : entry.core.sha,
        bytes: coreSent?.bytes ?? entry.core.bytes,
      },
      collections: newCollections,
      drops: drops.length > 0 ? drops : undefined,
      bytes: totalBytes,
      recordCount,
      updatedAt: new Date().toISOString(),
      fusion: { shardCount: shardTotal, collectionCount: Object.keys(newCollections).length },
    }
    const idx2: AccountIndex = {
      ...idx,
      version: 8,
      accounts: { ...idx.accounts, [userId]: newEntry },
      exportedAt: new Date().toISOString(),
    }
    const pinOpts: import('@/lib/telegram').PinAccountIndexOpts = {
      assumePinnedMessageId: lastSeenPinMessageId() ?? undefined,
    }
    const pinned = await pinAccountIndex(idx2, undefined, undefined, undefined, pinOpts)
    if (!pinned) continue

    // ── Verify: the tip must carry OUR refs (rival detection).
    // PERF (PRD §6 "no duplicate work"): the verify tip-fetch (getChat +
    // pin-text download = 2 more sequential RTTs) is SKIPPED when the pin
    // edit itself CONFIRMED our write: a successful editMessageText on the
    // pinned index is Telegram's own atomic confirmation that the tip holds
    // exactly idx2 — re-fetching what we just successfully wrote is pure
    // duplicated work (this takes a durable SET from ~5 RTTs to ~3).
    // The rival-detection verify still runs on every path where the pin did
    // NOT atomically confirm (discovery mode, ref-mode pointer swaps).
    let tipEntry: AccountEntryV8 | null = null
    if (pinOpts.confirmedFastEdit) {
      tipEntry = newEntry
    } else {
      const tip = await fetchAccountIndex(undefined, undefined, undefined, { fresh: true })
      const t = tip?.accounts?.[userId]
      if (!tip || !t || !isV8Entry(t)) continue
      tipEntry = t
    }
    const ok = confirmed.every((c) => tipEntry.collections?.[c.name]?.rev === c.ref.rev)
      && (!coreSent || tipEntry.core?.fileId === coreSent.fileId)
    if (!ok) continue // rival pinned between our steps — loop merges and re-pins

    // ── Confirmed: fold the durable base into the engine (fold-aware — late
    // writes that arrived mid-upload stay pending for the next round).
    for (const c of confirmed) {
      eng.commitDurable(c.name, c.ref, c.entries, c.fold)
      queueCleanup(userId, c.oldMessageIds)
    }
    if (coreSent) queueCleanup(userId, [entry.core.messageId])
    for (const name of newDrops) eng.commitDrop(name)
    eng.noteSyncConfirmed()
    a.noteDurableV8(userId, tipEntry)
    drainCleanup(userId, io)
    // Late writes that landed mid-upload survived the commit — arm a trailing
    // round so they flush immediately (their own gate awaits it).
    if (eng.pendingCollections().length > 0) a.rescheduleSync(userId)
    stats.syncs++
    return tipEntry
  }
  return null
}

// ─── Migration (V4 / V6 / V7 → V8 Fusion) ───────────────────────────────────

/**
 * Build the account's Fusion base from its full local state. The account's
 * records (from the V7 engine's full scan, store.records, or a manifest)
 * become collection files; the identity core becomes the core doc; the pin
 * flips to the format-8 entry. Old documents stay in the chat as a rollback
 * backup (only the superseded V7 sync doc is quietly deleted).
 */
async function migrateToV8(
  userId: string,
  idx: AccountIndex,
  entry: AccountEntry | undefined,
  eng: V8FusionEngine,
  io: V8DocIo,
  a: V8StoreAdapter,
): Promise<AccountEntryV8 | null> {
  const core = a.buildCoreManifest(userId)
  if (!core) return null

  // Records: the union of every local source (engine scan + store.records).
  const records = await a.collectMigrationRecords(userId)
  const byCollection = new Map<string, Map<string, RecordEntry>>()
  for (const r of records) {
    let m = byCollection.get(r.collection)
    if (!m) {
      m = new Map()
      byCollection.set(r.collection, m)
    }
    m.set(r.key, r)
  }
  // Seed the engine (instant memory puts — the pending overlay).
  for (const [name, entries] of byCollection) {
    for (const r of entries.values()) eng.put(r)
    void name
  }

  // Upload every collection's shard files.
  const collections: Record<string, V8CollectionRef> = {}
  /** Reuse the first-pass built entry maps + folds for the commit below. */
  const builtList: Array<{ name: string; ref: V8CollectionRef; entries: Map<string, RecordEntry>; fold: V8PendingFold }> = []
  for (const name of eng.pendingCollections()) {
    const built = await eng.buildShardDocs(name)
    if (!built) return null
    const refs = await mapBounded(built.docs, SHARD_UPLOAD_CONCURRENCY, async (d) =>
      io.uploadDoc(d.json, collectionFileName(userId, name, d.i, built.newN), collectionCaption(userId, name, d.i, built.newN)),
    )
    if (refs.some((r) => r === null)) return null
    stats.shardUploads += refs.length
    const shardRefs: V8ShardRef[] = refs.map((r, i) => ({ i: built.docs[i].i, fileId: r!.fileId, messageId: r!.messageId, bytes: r!.bytes, count: built.docs[i].entries.length }))
    const ref: V8CollectionRef = {
      rev: Math.max(0, ...shardRefs.map((s) => s.messageId)),
      count: built.entries.size,
      bytes: shardRefs.reduce((s, x) => s + x.bytes, 0),
      shards: shardRefs,
      updatedAt: new Date().toISOString(),
    }
    collections[name] = ref
    builtList.push({ name, ref, entries: built.entries, fold: built.fold })
  }

  // Core doc.
  const coreSent = await io.uploadDoc(JSON.stringify(core), coreFileName(userId), coreCaption(userId))
  if (!coreSent) return null

  // Entry + pin.
  let recordCount = 0
  let totalBytes = coreSent.bytes
  let shardTotal = 0
  for (const cref of Object.values(collections)) {
    recordCount += cref.count
    totalBytes += cref.bytes
    shardTotal += cref.shards.length
  }
  const newEntry: AccountEntryV8 = {
    userId,
    format: 8,
    messageId: Math.max(coreSent.messageId, ...Object.values(collections).map((c) => c.rev), 0),
    core: { fileId: coreSent.fileId, messageId: coreSent.messageId, sha: manifestContentSha(core), bytes: coreSent.bytes },
    collections,
    bytes: totalBytes,
    recordCount,
    updatedAt: new Date().toISOString(),
    fusion: { shardCount: shardTotal, collectionCount: Object.keys(collections).length },
  }
  const idx2: AccountIndex = {
    ...idx,
    version: 8,
    accounts: { ...idx.accounts, [userId]: newEntry },
    exportedAt: new Date().toISOString(),
  }
  const pinned = await pinAccountIndex(idx2, undefined, undefined, undefined, {
    assumePinnedMessageId: lastSeenPinMessageId() ?? undefined,
  })
  if (!pinned) return null

  // Verify the tip carries our entry.
  const tip = await fetchAccountIndex(undefined, undefined, undefined, { fresh: true })
  const tipEntry = tip?.accounts?.[userId]
  if (!tipEntry || !isV8Entry(tipEntry)) return null
  if (tipEntry.core.fileId !== coreSent.fileId) return null

  // Confirmed: the engine owns the records — purge legacy sources.
  for (const b of builtList) eng.commitDurable(b.name, b.ref, b.entries, b.fold)
  a.purgeLocalRecords(userId)
  a.disposeLegacyEngine(userId)
  eng.noteSyncConfirmed()
  a.noteDurableV8(userId, tipEntry)
  stats.migrations++
  // Quiet cleanup: only the superseded V7 sync doc / V4 manifest message.
  if (entry) {
    const legacyMsgId = (entry as { docId?: number; messageId?: number }).docId ?? (entry as { messageId?: number }).messageId
    if (legacyMsgId) queueCleanup(userId, [legacyMsgId])
  }
  return tipEntry
}

// ─── Rehydrate (read path) ──────────────────────────────────────────────────

/**
 * Cold-restore an account from its Fusion pin: core doc → identity, each
 * changed collection file set → the engine (parallel downloads, bounded).
 * Collections already at their rev are skipped — a freshness refresh after
 * a single small write downloads exactly ONE shard document.
 */
export async function rehydrateV8Account(
  userId: string,
  entry: AccountEntryV8,
): Promise<{
  attempted: boolean
  users: number
  apiKeys: number
  records: number
  logs: number
  files: number
  error?: string
}> {
  const a = adapter
  if (!a) return { attempted: false, users: 0, apiKeys: 0, records: 0, logs: 0, files: 0 }

  // ── COLD-INSTANCE BOOTSTRAP: identity BEFORE the engine ─────────────────
  // The engine registry (engineForV8) and the account-bound doc-IO
  // (makeDocIo) both resolve through the user's DB id — which a fresh
  // serverless instance only learns from the core manifest itself. The V8
  // port originally obtained the engine FIRST, so on every cold instance
  // rehydrateV8Account was a silent no-op (attempted:false): authenticate()'s
  // rehydrate-on-miss restored NOTHING, and email+password login failed with
  // "Incorrect email or password" even though the credentials were correct —
  // the exact "logged back in with my password and still unauthorized" bug.
  // (V7 already restored the core before engine work; this restores that
  // ordering.) Download the core doc with the DEFAULT env credentials (the
  // same route the account index came from), restore identity, THEN obtain
  // the engine + account-bound IO.
  let counts = { users: 0, apiKeys: 0, records: 0, logs: 0, files: 0 }
  let eng = a.engineForV8(userId)
  let io = a.makeDocIo(userId)
  if (!eng) {
    const bootText = docCacheGet(entry.core.fileId) ?? (await downloadJsonDocument(entry.core.fileId))
    if (bootText === null) {
      return { attempted: true, users: 0, apiKeys: 0, records: 0, logs: 0, files: 0, error: 'core doc download failed (cold bootstrap)' }
    }
    docCacheSet(entry.core.fileId, bootText)
    let bootCore: AccountManifest
    try {
      bootCore = JSON.parse(bootText) as AccountManifest
    } catch (err) {
      return { attempted: true, users: 0, apiKeys: 0, records: 0, logs: 0, files: 0, error: `core parse: ${(err as Error).message}` }
    }
    counts = a.restoreCoreManifest(bootCore)
    eng = a.engineForV8(userId)
    io = a.makeDocIo(userId)
  }
  if (!eng || !io) return { attempted: true, ...counts, records: 0, error: 'no engine/doc-io after core restore' }
  eng.bindIo(io)
  try {
    // 1. Core doc → identity (warm path; after the bootstrap above the
    // docCache hit + restoreCoreManifest's idempotent dedup make this a
    // cheap no-op that just refreshes logs/files counts).
    const coreText = docCacheGet(entry.core.fileId) ?? (await downloadJsonDocument(entry.core.fileId))
    if (coreText === null) return { attempted: true, users: 0, apiKeys: 0, records: 0, logs: 0, files: 0, error: 'core doc download failed' }
    docCacheSet(entry.core.fileId, coreText)
    let core: AccountManifest
    try {
      core = JSON.parse(coreText) as AccountManifest
    } catch (err) {
      return { attempted: true, users: 0, apiKeys: 0, records: 0, logs: 0, files: 0, error: `core parse: ${(err as Error).message}` }
    }
    const warmCounts = a.restoreCoreManifest(core)
    counts = {
      users: counts.users + warmCounts.users,
      apiKeys: counts.apiKeys + warmCounts.apiKeys,
      records: counts.records + warmCounts.records,
      logs: counts.logs + warmCounts.logs,
      files: counts.files + warmCounts.files,
    }

    // 2. Collection files (skip unchanged revs; parallel, bounded).
    const changed = Object.entries(entry.collections ?? {}).filter(([name, cref]) => !eng.hasCollectionAtRev(name, cref.rev))
    const loaded = await mapBounded(changed, 6, async ([name, cref]) => {
      const merged = new Map<string, RecordEntry>()
      const texts = await mapBounded(cref.shards ?? [], 6, async (s) => docCacheGet(s.fileId) ?? (await downloadJsonDocument(s.fileId)))
      for (let i = 0; i < (cref.shards ?? []).length; i++) {
        const text = texts[i]
        if (text === null) return null
        docCacheSet(cref.shards[i].fileId, text)
        let doc: { kind?: string; entries?: Record<string, V8CollectionDocEntry> }
        try {
          doc = JSON.parse(text)
        } catch {
          continue
        }
        if (!doc || doc.kind !== 'v8-collection' || !doc.entries) continue
        for (const [key, e] of Object.entries(doc.entries)) {
          if (!e || typeof e.v !== 'string') continue
          merged.set(key, {
            id: e.g || `${name}|${key}`,
            userId: eng.dbUserId,
            collection: name,
            key,
            value: e.v,
            valueType: e.t || 'string',
            telegramMessageId: e.m ?? null,
            valueRef: e.r ?? null,
            createdAt: e.c || new Date().toISOString(),
            updatedAt: e.u || e.c || new Date().toISOString(),
          })
        }
      }
      eng.setDurableCollection(name, merged, cref)
      return merged.size
    })
    if (loaded.some((n) => n === null)) {
      return { attempted: true, ...counts, error: 'collection doc download failed' }
    }

    // 3. Mirror remote drops (absent-in-pin resurrection guard).
    reconcileRevs(eng, entry)

    a.noteDurableV8(userId, entry)
    stats.rehydrates++
    const recordsRestored = Object.values(entry.collections ?? {}).reduce((s, c) => s + c.count, 0)
    return { attempted: true, ...counts, records: recordsRestored }
  } catch (err) {
    noteError('rehydrateV8', err)
    return { attempted: true, users: 0, apiKeys: 0, records: 0, logs: 0, files: 0, error: (err as Error).message }
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function safeName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)
}

function collectionFileName(userId: string, name: string, i: number, n: number): string {
  return `onyxbase-v8-${safeName(userId)}-${safeName(name)}-s${i}of${n}.json.gz`
}

function collectionCaption(userId: string, name: string, i: number, n: number): string {
  return `${V8_COLLECTION_MARKER}\nuserId=${userId}\ncollection=${name}\nshard=${i}/${n}`
}

function coreFileName(userId: string): string {
  return `onyxbase-v8-${safeName(userId)}-core.json.gz`
}

function coreCaption(userId: string): string {
  return `${V8_CORE_MARKER}\nuserId=${userId}`
}

function dedupe(xs: string[]): string[] {
  return Array.from(new Set(xs))
}

// Re-exported for the io binder in data-store (keeps caption format in one place).
export { collectionFileName, collectionCaption, coreFileName, coreCaption }
