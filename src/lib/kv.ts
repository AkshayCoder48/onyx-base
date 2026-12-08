/**
 * Onyx Base — core key-value operations shared by the REST API (v1) and the
 * dashboard API.
 *
 * Storage: in-memory store + JSON cache + Telegram mirror (see store.ts).
 * No Prisma, no SQLite. Telegram is the durable backup; the JSON cache
 * (`db/cloudkv.json`) mirrors it so the index survives restarts.
 */

import {
  coerceValue,
  detectValueType,
  type AuthenticatedUser,
} from '@/lib/auth'
import {
  upsertRecord,
  upsertRecordsBulk,
  findRecord,
  findRecordAsync,
  deleteRecord,
  listRecordsAsync,
  addLog,
  resolveChatId,
  resolveBotToken,
  resolveBotApiBaseUrl,
  maybeRehydrateAccount,
  backgroundFreshenAccount,
  flushAccountSync,
  offloadLargeRecordValue,
  LARGE_VALUE_THRESHOLD_BYTES,
} from '@/lib/data-store'
import { downloadJsonDocument } from '@/lib/telegram'
import { notifyRealtime } from '@/lib/realtime'
import { perfLatency } from '@/lib/perf'

export interface SetOptions {
  /** The record key (required for set/touch operations). */
  key?: string
  collection?: string
  source?: string
  /** Raw string value; will be coerced. Mutually exclusive with `json`. */
  raw?: string
  /** Already-typed JSON value. */
  json?: unknown
  /** V3: minutes until the key expires (lazy expiry on read + sweep). */
  ttlMinutes?: number | null
  /** V3: searchable tags. */
  tags?: string[] | null
}

export interface RecordView {
  key: string
  value: unknown
  valueType: string
  collection: string
  updatedAt: string
  createdAt: string
  /** V3: key TTL (null = never expires). */
  expiresAt?: string | null
  /** V3: searchable tags. */
  tags?: string[] | null
  /** True when the write was confirmed in the durable Telegram mirror before
   * responding. Only set on setKey results. */
  durable?: boolean
}

function toView(r: {
  key: string
  value: string
  valueType: string
  collection: string
  updatedAt: string
  createdAt: string
  expiresAt?: string | null
  tags?: string[] | null
  valueRef?: { fileId: string; messageId: number; bytes: number } | null
}): RecordView {
  // Large-value refs resolve only on single-key GET (getKey). List/export
  // show a placeholder — resolving N multi-MB documents per listing would
  // be ruinous, and no list consumer needs inline chunk bytes.
  if (r.valueRef?.fileId) {
    return {
      key: r.key,
      value: `[large value — ${r.valueRef.bytes} bytes, fetch via GET]`,
      valueType: r.valueType,
      collection: r.collection,
      updatedAt: r.updatedAt,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt ?? null,
      tags: r.tags ?? null,
    }
  }
  let parsed: unknown = r.value
  try {
    parsed = JSON.parse(r.value)
  } catch {
    /* keep raw */
  }
  return {
    key: r.key,
    value: parsed,
    valueType: r.valueType,
    collection: r.collection,
    updatedAt: r.updatedAt,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt ?? null,
    tags: r.tags ?? null,
  }
}

/** View + durability diagnostics returned by setKey (the syncMs field is
 * additive — never part of the stored record). */
export type SetKeyResult = RecordView & { durable: boolean; syncMs?: number }

/**
 * Set (upsert) a key. DURABLE before responding: large values are offloaded
 * to their own Telegram document, then the merged account manifest is
 * pinned — only then do we answer. This is what makes writes survive
 * serverless instance recycling (the old fire-and-forget sync evaporated).
 * Returns the resulting record view (+ `durable` flag + `syncMs` diagnostic).
 */
export async function setKey(
  user: AuthenticatedUser,
  opts: SetOptions,
): Promise<SetKeyResult> {
  const collectionName = opts.collection || 'default'

  let value: unknown
  let valueType: string
  if (opts.json !== undefined) {
    value = opts.json
    valueType = detectValueType(value)
  } else {
    const coerced = coerceValue(opts.raw ?? '')
    value = coerced.value
    valueType = coerced.type
  }
  const serialized = JSON.stringify(value)

  // Resolve the user's custom Telegram chat ID + bot token + Bot API URL (falls back to env defaults).
  const chatId = resolveChatId(user.dbUserId)
  const botToken = resolveBotToken(user.dbUserId)
  const botApiBaseUrl = resolveBotApiBaseUrl(user.dbUserId)

  const { record } = upsertRecord(user.dbUserId, user.userId, {
    collection: collectionName,
    key: opts.key ?? '',
    value: serialized,
    valueType,
    chatId,
    botToken,
    botApiBaseUrl,
    // undefined = preserve existing TTL/tags on update; a new record gets
    // null (never expires, untagged) unless explicitly provided here.
    expiresAt:
      opts.ttlMinutes && opts.ttlMinutes > 0
        ? new Date(Date.now() + opts.ttlMinutes * 60_000).toISOString()
        : undefined,
    tags: opts.tags && opts.tags.length > 0 ? opts.tags : undefined,
  })

  // Durability gate: offload large values, then await the merged manifest
  // sync. On failure we still answer ok (the value IS readable from this
  // instance and the debounced scheduler retries the sync) but flag it.
  // Hard 25s deadline over the WHOLE gate (offload + sync). Transports
  // fail fast (no in-request 429 sleeps) and the sync is bounded at 20s,
  // so healthy writes land in ~2-4s and flooded writes fail in ~1-3s; the
  // deadline is purely a backstop (orphaned work may still land the pin —
  // bonus, the client's idempotent retry is the real backstop).
  let durable = false
  const syncStart = Date.now()
  try {
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => {
        console.error(`[kv] durability gate deadline (25s) exceeded for ${collectionName}/${record.key}`)
        resolve(false)
      }, 25000)
    })
    const gate = (async () => {
      await offloadLargeRecordValue(user.dbUserId, collectionName, record.key, chatId, botToken, botApiBaseUrl)
      return await flushAccountSync(user.userId)
    })()
    durable = await Promise.race([gate, timeout]).finally(() => {
      if (timer) clearTimeout(timer)
      // Swallow late rejections from the orphaned gate (it may still fail
      // after we answered — must never surface as unhandled).
      gate.catch(() => {})
    })
  } catch (err) {
    console.error(`[kv] durable sync failed for ${collectionName}/${record.key}:`, err)
  }
  const syncMs = Date.now() - syncStart
  perfLatency('op:kv.syncGate', syncMs)

  await logAction(user, 'set', record.key, `collection=${collectionName}`, opts.source)
  notifyRealtime({ userId: user.userId, event: 'set', collection: collectionName, key: record.key })
  // V3: event webhook (fire-and-forget, HMAC-signed).
  try {
    const { fireWebhook } = await import('@/lib/db-features')
    fireWebhook(user, 'record.set', {
      collection: collectionName,
      key: record.key,
      durable,
      source: opts.source ?? 'api',
    })
  } catch {
    /* webhooks are best-effort */
  }
  // Echo the ORIGINAL value (the stored record may now hold only a
  // large-value ref + '' — toView(record) would return a placeholder).
  return {
    key: record.key,
    value,
    valueType,
    collection: record.collection,
    updatedAt: record.updatedAt,
    expiresAt: record.expiresAt ?? null,
    tags: record.tags ?? null,
    createdAt: record.createdAt,
    durable,
    syncMs,
  }
}

/** Get a single key (or null). Large-value refs are resolved transparently.
 * V7 'Ignis': full read-through — a memory miss lazily downloads the ONE
 * segment whose key range contains the key (bounded RAM, no full scan). */
export async function getKey(
  user: AuthenticatedUser,
  key: string,
  collection = 'default',
): Promise<RecordView | null> {
  const rec = await findRecordAsync(user.dbUserId, collection, key)
  if (!rec) return null
  // V3 lazy TTL: an expired key reads as missing (the sweep removes it).
  if (expired(rec)) return null
  await logAction(user, 'get', key, `collection=${collection}`, 'api')
  if (rec.valueRef?.fileId) {
    try {
      const botToken = resolveBotToken(user.dbUserId)
      const botApiBaseUrl = resolveBotApiBaseUrl(user.dbUserId)
      const text = await downloadJsonDocument(rec.valueRef.fileId, botToken, botApiBaseUrl)
      if (text === null) {
        console.error(`[kv] large-value ref unreadable for ${collection}/${key}`)
        return null
      }
      let parsed: unknown = text
      try {
        parsed = JSON.parse(text)
      } catch {
        /* keep raw */
      }
      return {
        key: rec.key,
        value: parsed,
        valueType: rec.valueType,
        collection: rec.collection,
        updatedAt: rec.updatedAt,
        createdAt: rec.createdAt,
      }
    } catch (err) {
      console.error(`[kv] large-value ref resolution failed for ${collection}/${key}:`, err)
      return null
    }
  }
  return toView(rec)
}

/**
 * Get a single key with read-your-writes recovery across serverless
 * instances — HIT PATH IS NON-BLOCKING (perf overhaul).
 *
 * A local hit returns from engine memory IMMEDIATELY (single-digit ms); the
 * cross-instance freshness check runs DETACHED (backgroundFreshenAccount:
 * micro-cached getChat, 2s guard) so warm GETs pay zero Telegram RTTs.
 *
 * A local MISS still BLOCKS on a FRESH rehydrate (bypasses guard + micro-cache)
 * and retries before answering 404 — this is the read-your-writes net that
 * makes a write pinned milliseconds ago on ANOTHER instance visible here
 * (the old OTP emailed-flag bug). Fresh misses are rate-limited (750ms) so
 * polling a genuinely-missing key cannot stampede getChat.
 */
export async function getKeyWithRehydrate(
  user: AuthenticatedUser,
  key: string,
  collection = 'default',
): Promise<RecordView | null> {
  const rec = await getKey(user, key, collection)
  if (rec) {
    // Non-blocking freshness: another instance may have updated this key;
    // the next request sees it (≤2s window — same staleness the old blocking
    // guard already accepted, now off the request path).
    backgroundFreshenAccount(user.userId)
    return rec
  }
  // Miss: blocking FRESH rehydrate + retry (read-your-writes across instances).
  const rehydrated = await maybeRehydrateAccount(user.userId, { fresh: true })
  if (rehydrated) {
    const retry = await getKey(user, key, collection)
    if (retry) return retry
  }
  // FORCED final pass: the fresh attempt can be interval-guard-blocked
  // (750ms window stamped by a prior rehydrate) or transiently throttle-blocked
  // while the manifest pin that carries THIS key is already durable — a burst
  // SET→GET then answered a bogus 404 for a key that exists. Mutations get
  // this forced recovery already (deleteKey); reads deserve the same net:
  // one bypass-the-guards rehydrate (in-flight sharing still dedupes) before
  // we are willing to say "not found".
  const forced = await maybeRehydrateAccount(user.userId, { fresh: true, force: true }).catch(() => false)
  if (forced) {
    const retry = await getKey(user, key, collection)
    if (retry) return retry
  }
  return rec
}

// ─── Read-path convergence (read-your-writes for DASHBOARD reads) ───────────

/**
 * Converge this instance's view with the durable tip BEFORE serving a
 * dashboard list/read. Fixes the "created it and it vanished" class: the UI
 * optimistically shows a mutation, then a refetch landing on a DIFFERENT
 * (stale) serverless instance returned the pre-mutation state and the UI
 * regressed. Costs ~1 micro-cached getChat per 1.5s window in the steady
 * state (the rev-compare skips the manifest download when we already hold
 * the tip). `forceFresh` (?fresh=1 — the immediate post-mutation refetch)
 * bypasses the micro-cache + guards: one REAL getChat, then rehydrate if the
 * tip moved. Never throws; staleness is bounded by the pin micro-cache TTL.
 */
export async function convergeAccountView(
  user: AuthenticatedUser,
  opts?: { forceFresh?: boolean },
): Promise<void> {
  try {
    if (opts?.forceFresh) {
      await maybeRehydrateAccount(user.userId, { fresh: true, force: true })
    } else {
      await maybeRehydrateAccount(user.userId, { fresh: false })
    }
  } catch {
    /* best-effort convergence — never blocks the read */
  }
}

// ─── Multi-key operations: MGET / MSET (perf overhaul Phase 3/4/8) ──────────

export interface MgetResultItem {
  key: string
  collection: string
  found: boolean
  value?: unknown
  type?: string
  updatedAt?: string
}

function mgetItemView(
  key: string,
  collection: string,
  rec: { value: string; valueType: string; updatedAt: string },
): MgetResultItem {
  let parsed: unknown = rec.value
  try {
    parsed = JSON.parse(rec.value)
  } catch {
    /* keep raw */
  }
  return { key, collection, found: true, value: parsed, type: rec.valueType, updatedAt: rec.updatedAt }
}

/**
 * Multi-key GET (MGET): ONE request, N lookups, at most ONE fresh-rehydrate
 * retry pass for collectively-missing keys. Preserves the caller's key order
 * and reports missing keys PER-KEY (found:false) — never 404s the whole
 * batch. Large-value refs resolve transparently (same as single GET).
 *
 * Perf: N separate /v1/get calls cost N HTTP round trips + N auth lookups +
 * up to N freshness getChats; this costs one of each.
 */
export async function mgetKeys(
  user: AuthenticatedUser,
  keys: string[],
  collection = 'default',
): Promise<MgetResultItem[]> {
  // PERF (PRD §6): lookups run in bounded parallel (6) instead of strictly
  // sequential awaits — a cold mget that lazy-loads multiple distinct shards
  // downloads them together instead of one-per-RTT. `findRecordAsync` is a
  // per-key engine get (no shared mutable state), so parallelism is safe;
  // ordering of the RESULT is preserved by writing into a fixed index.
  const results: MgetResultItem[] = new Array(keys.length)
  const missingIdx: number[] = []
  const CONC = 6
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < keys.length) {
      const i = cursor++
      const rec = await findRecordAsync(user.dbUserId, collection, keys[i])
      if (!rec) {
        missingIdx.push(i)
        results[i] = { key: keys[i], collection, found: false }
        continue
      }
      if (rec.valueRef?.fileId) {
        const view = await getKey(user, keys[i], collection)
        if (view) {
          results[i] = {
            key: keys[i],
            collection,
            found: true,
            value: view.value,
            type: view.valueType,
            updatedAt: view.updatedAt,
          }
        } else {
          missingIdx.push(i)
          results[i] = { key: keys[i], collection, found: false }
        }
        continue
      }
      results[i] = mgetItemView(keys[i], collection, rec)
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONC, keys.length) }, () => worker()))
  if (missingIdx.length > 0) {
    // Collective miss recovery: ONE fresh rehydrate for the whole batch, then
    // a retry pass over just the missing keys (750ms-guarded — same net as
    // the single-key miss path). Sequential here on purpose: the rehydrate
    // already loaded everything the engine could need.
    const rehydrated = await maybeRehydrateAccount(user.userId, { fresh: true })
    if (rehydrated) {
      for (const i of missingIdx) {
        const rec = await findRecordAsync(user.dbUserId, collection, keys[i])
        if (rec && !rec.valueRef?.fileId) {
          results[i] = mgetItemView(keys[i], collection, rec)
        }
      }
    }
  }
  await logAction(user, 'mget', keys[0] ?? null, `${keys.length} keys, collection=${collection}`, 'api')
  return results
}

export interface BulkSetEntry {
  key: string
  /** Typed JSON value (same coercion surface as /v1/set body.value). */
  value: unknown
  collection?: string
}

export interface BulkSetResultItem {
  key: string
  collection: string
  ok: boolean
  error?: string
  record?: RecordView
}

/**
 * Multi-key SET (MSET): N upserts in memory + ONE merged durability sync
 * (one sync doc upload + one pin + one verify for the whole batch — the
 * single-flight coalescing runner). N separate /v1/set calls would each run
 * their own multi-RTT sync and contend on the index pin; this collapses the
 * Telegram cost of a burst from O(N) to O(1).
 *
 * Idempotent (upsert by collection+key) — safe to retry the whole batch when
 * durable=false. Per-entry errors (bad key shape) never abort the batch.
 */
export async function setKeysBulk(
  user: AuthenticatedUser,
  entries: BulkSetEntry[],
  source = 'api',
): Promise<{ results: BulkSetResultItem[]; durable: boolean }> {
  const inputs: ImportInput[] = []
  const results: BulkSetResultItem[] = []
  for (const e of entries) {
    const key = String(e?.key ?? '').trim()
    const collectionName = String(e?.collection || 'default')
    if (!key) {
      results.push({
        key: String(e?.key ?? ''),
        collection: collectionName,
        ok: false,
        error: '`key` is required and must be a non-empty string.',
      })
      continue
    }
    inputs.push({ key, collection: collectionName, json: e.value })
    results.push({ key, collection: collectionName, ok: true })
  }
  const { durable } = await importRecords(user, inputs, source)
  // Build per-entry record views from memory (findRecord is an O(log n)
  // engine lookup — no Telegram).
  for (let i = 0; i < results.length; i++) {
    const r = results[i]
    if (!r.ok) continue
    const rec = findRecord(user.dbUserId, r.collection, r.key)
    if (!rec) {
      r.ok = false
      r.error = 'record missing after upsert'
      continue
    }
    r.record = toView(rec)
  }
  return { results, durable }
}

export interface ImportInput {
  key: string
  collection?: string
  json: unknown
  /**
   * Pre-uploaded large-value ref — skips the offload upload for this record
   * (the doc is already on Telegram). Verified via getFile; on failure the
   * record falls back to inline + normal offload. Master-key only.
   */
  valueRef?: { fileId: string; messageId?: number; bytes?: number }
  /** Stored valueType override (needed with valueRef so reads decode right). */
  valueType?: string
}

/**
 * Bulk import: upsert N records into this instance's memory, then ONE merged
 * manifest sync (one pin) for all of them. Per-key syncs would throttle
 * same-chat pins (Telegram serializes + rate-limits pins hard); a single pin
 * for hundreds of records stays far under throttle limits. Idempotent
 * (upsert by collection+key) — safe to retry the whole batch when
 * durable=false.
 */
export async function importRecords(
  user: AuthenticatedUser,
  records: ImportInput[],
  source = 'dashboard',
): Promise<{ imported: number; durable: boolean }> {
  const chatId = resolveChatId(user.dbUserId)
  const botToken = resolveBotToken(user.dbUserId)
  const botApiBaseUrl = resolveBotApiBaseUrl(user.dbUserId)
  const refKeys = new Set<string>()
  const bulk: Array<{
    collection: string
    key: string
    value: string
    valueType: string
    valueRef?: { fileId: string; messageId: number; bytes: number } | null
  }> = []
  for (const r of records) {
    const key = String(r.key ?? '').trim()
    if (!key) continue
    const collectionName = String(r.collection || 'default')
    const value = r.json ?? null
    const valueType = r.valueType || detectValueType(value)
    if (r.valueRef?.fileId) {
      // Pre-uploaded ref (master-key importer already put the doc on
      // Telegram): mirror offload's end-state exactly (valueRef + empty
      // value). Trust-but-document: the importer MUST verify with a
      // read-back (a bad fileId breaks reads).
      bulk.push({
        collection: collectionName,
        key,
        value: '',
        valueType,
        valueRef: {
          fileId: r.valueRef.fileId,
          messageId: r.valueRef.messageId ?? 0,
          bytes: r.valueRef.bytes ?? 0,
        },
      })
      refKeys.add(`${collectionName}|${key}`)
    } else {
      bulk.push({
        collection: collectionName,
        key,
        value: JSON.stringify(value),
        valueType,
      })
    }
  }
  // O(n) bulk upsert (Map-indexed) — the per-record upsertRecord path was
  // O(n²) on large imports (a 100k-key import took minutes just in
  // findRecord scans).
  const imported = upsertRecordsBulk(user.dbUserId, user.userId, bulk)

  // Same durability gate as setKey: offload large values, then ONE merged
  // sync for the whole batch. Hard 25s deadline over the whole gate.
  let durable = false
  try {
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => {
        console.error(`[kv] import durability gate deadline (25s) exceeded (${imported} records)`)
        resolve(false)
      }, 25000)
    })
    const gate = (async () => {
      // Offload only records that CAN be large — the size check here avoids
      // an O(n) findRecord scan per small record (5000 small records × a
      // 100k store used to burn seconds of pure scanning per batch).
      // PERF: large-value offloads upload Telegram documents — they run in
      // bounded parallel (4) instead of sequential awaits (100 large values
      // in one import used to serialize 100 upload RTTs).
      const largeItems = bulk.filter((item) => {
        if (refKeys.has(`${item.collection}|${item.key}`)) return false
        return (item.value?.length ?? 0) > LARGE_VALUE_THRESHOLD_BYTES
      })
      let offloadCursor = 0
      const offloadWorker = async (): Promise<void> => {
        while (offloadCursor < largeItems.length) {
          const item = largeItems[offloadCursor++]
          await offloadLargeRecordValue(
            user.dbUserId,
            item.collection,
            item.key,
            chatId,
            botToken,
            botApiBaseUrl,
          ).catch(() => undefined)
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, largeItems.length) }, () => offloadWorker()))
      return await flushAccountSync(user.userId)
    })()
    durable = await Promise.race([gate, timeout]).finally(() => {
      if (timer) clearTimeout(timer)
      gate.catch(() => {})
    })
  } catch (err) {
    console.error(`[kv] import sync failed (${imported} records):`, err)
  }

  await logAction(user, 'import', undefined, `${imported} records`, source)
  return { imported, durable }
}

/**
 * Delete a key. Returns whether a record was removed.
 * Rehydrate-first: on a local miss the record may still exist durably
 * (this cold instance simply hasn't hydrated it yet) — pull the latest
 * manifest and retry before answering "not found", so deletes don't 404
 * spuriously. The merged manifest sync is awaited, so a returned delete
 * is durable (plus a tombstone stops resurrection).
 */
export async function deleteKey(
  user: AuthenticatedUser,
  key: string,
  collection = 'default',
  source = 'api',
): Promise<{ removed: boolean; durable: boolean }> {
  const chatId = resolveChatId(user.dbUserId)
  const botToken = resolveBotToken(user.dbUserId)
  const botApiBaseUrl = resolveBotApiBaseUrl(user.dbUserId)
  // V7 'Ignis': ensure the record's segment is loaded (lazy read-through)
  // BEFORE the synchronous delete lookup — an evicted segment would make the
  // sync deleteRecord miss and answer a spurious 404.
  await findRecordAsync(user.dbUserId, collection, key).catch(() => undefined)
  let removed = deleteRecord(user.dbUserId, collection, key, chatId, botToken, botApiBaseUrl)
  if (!removed) {
    // Mutations get FORCED recovery: skip the fresh-guard (rate limiting) —
    // in-flight sharing still dedupes concurrent deletes. A guard-blocked
    // rehydrate here answered a spurious 404 for a key that existed durably.
    const rehydrated = await maybeRehydrateAccount(user.userId, { fresh: true, force: true })
    if (rehydrated) {
      removed = deleteRecord(user.dbUserId, collection, key, chatId, botToken, botApiBaseUrl)
    }
    if (!removed) {
      // One last single-shot retry after a beat: the cold-boot compile window
      // can race the engine's first hydration (observed once in the rig —
      // deleteRecord missed on a partially-hydrated engine; state converged
      // via the repair loop, but the client saw a needless 404).
      await new Promise((r) => setTimeout(r, 350))
      removed = deleteRecord(user.dbUserId, collection, key, chatId, botToken, botApiBaseUrl)
    }
    if (!removed) return { removed: false, durable: false }
  }
  let durable = false
  try {
    durable = await flushAccountSync(user.userId)
    if (!durable) console.error(`[kv] delete sync unconfirmed for ${collection}/${key}`)
  } catch (err) {
    console.error(`[kv] delete sync failed for ${collection}/${key}:`, err)
  }
  await logAction(user, 'delete', key, `collection=${collection}`, source)
  notifyRealtime({ userId: user.userId, event: 'delete', collection, key })
  // V3: event webhook (fire-and-forget, HMAC-signed).
  try {
    const { fireWebhook } = await import('@/lib/db-features')
    fireWebhook(user, 'record.delete', { collection, key, durable, source })
  } catch {
    /* webhooks are best-effort */
  }
  return { removed: true, durable }
}

/** List all keys for a collection (or every collection when collection=undefined).
 * V7 'Ignis': ensures cold segments are loaded (bounded parallel downloads)
 * before the k-way merge. */
/** Lazy TTL check — expired records read as missing immediately; the
 * physical removal happens on sweep (bot /sweep, /api/v1/maintenance/sweep). */
function expired(r: { expiresAt?: string | null }): boolean {
  if (!r.expiresAt) return false
  const t = Date.parse(r.expiresAt)
  return Number.isFinite(t) && t < Date.now()
}

/** V3 lazy TTL expiry — also exported for other read paths. */
export function isRecordExpired(r: { expiresAt?: string | null }): boolean {
  return expired(r)
}

export async function listKeys(
  user: AuthenticatedUser,
  collection?: string,
): Promise<RecordView[]> {
  const records = await listRecordsAsync(user.dbUserId, collection)
  return records.filter((r) => !expired(r)).map(toView)
}

/**
 * PERF (PRD §6/§8 — the listing N+1): paginated listing endpoints used
 * listKeys + JSON.parse on EVERY record's value, then returned one 100-row
 * page — O(collection) parses for O(page) output. This variant returns
 * values as the RAW serialized strings; the caller parses only the slice
 * it actually returns. Same ordering, same TTL filtering, same fields —
 * only `value` stays a string until the caller wants it parsed.
 */
export interface RawRecordView {
  key: string
  value: string
  valueType: string
  collection: string
  updatedAt: string
  createdAt: string
  expiresAt?: string | null
  tags?: string[] | null
  valueRef?: { fileId: string; messageId: number; bytes: number } | null
}

export async function listKeysRaw(
  user: AuthenticatedUser,
  collection?: string,
): Promise<RawRecordView[]> {
  const records = await listRecordsAsync(user.dbUserId, collection)
  return records.filter((r) => !expired(r)).map((r) => ({
    key: r.key,
    value: r.value,
    valueType: r.valueType,
    collection: r.collection,
    updatedAt: r.updatedAt,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt ?? null,
    tags: r.tags ?? null,
    valueRef: r.valueRef ?? null,
  }))
}

/**
 * The raw-value listing WITH the same read-your-writes recovery as
 * listKeysWithRehydrate: non-empty lists converge with the durable tip
 * (micro-cached getChat, near-free steady state); EMPTY lists block on a
 * fresh rehydrate before answering (a cold instance must not show 0 rows
 * that exist durably). The dashboard records route uses this so the
 * pagination win does not cost the correctness net.
 */
export async function listKeysRawWithRehydrate(
  user: AuthenticatedUser,
  collection?: string,
  opts?: { forceFresh?: boolean },
): Promise<RawRecordView[]> {
  let rows = await listKeysRaw(user, collection)
  if (rows.length > 0) {
    await convergeAccountView(user, opts)
    rows = await listKeysRaw(user, collection)
    return rows
  }
  const rehydrated = await maybeRehydrateAccount(user.userId, { fresh: true, force: opts?.forceFresh })
  if (!rehydrated) return rows
  return await listKeysRaw(user, collection)
}

/**
 * List keys with read-your-writes recovery. Non-empty views now CONVERGE
 * with the durable tip before answering (micro-cached getChat + rev-compare
 * — near-free in the steady state): a stale non-empty list used to mask
 * writes pinned by other instances ("created it and it vanished"). Empty
 * views keep the blocking FRESH rehydrate (a cold instance must not list 0
 * records that exist durably).
 */
export async function listKeysWithRehydrate(
  user: AuthenticatedUser,
  collection?: string,
  opts?: { forceFresh?: boolean },
): Promise<RecordView[]> {
  let records = await listKeys(user, collection)
  if (records.length > 0) {
    await convergeAccountView(user, opts)
    records = await listKeys(user, collection)
    return records
  }
  const rehydrated = await maybeRehydrateAccount(user.userId, { fresh: true, force: opts?.forceFresh })
  if (!rehydrated) return records
  records = await listKeys(user, collection)
  return records
}

/**
 * Export every record (optionally scoped to a collection) as a JSON object.
 * Same hit-path-non-blocking recovery as list: non-empty exports return
 * from memory with a detached freshness refresh; empty exports block on a
 * fresh rehydrate (a cold instance must not export {} while durable records
 * exist on Telegram).
 */
export async function exportData(
  user: AuthenticatedUser,
  collection?: string,
): Promise<Record<string, unknown>> {
  let records = await listKeys(user, collection)
  if (records.length === 0) {
    const rehydrated = await maybeRehydrateAccount(user.userId, { fresh: true })
    if (rehydrated) records = await listKeys(user, collection)
  } else {
    backgroundFreshenAccount(user.userId)
  }
  const out: Record<string, unknown> = {}
  for (const r of records) {
    const bucket = r.collection === 'default' ? '' : `${r.collection}.`
    out[`${bucket}${r.key}`] = r.value
  }
  return out
}

/** Write an audit log entry. */
export async function logAction(
  user: AuthenticatedUser,
  action: string,
  key?: string | null,
  detail?: string | null,
  source = 'api',
  ip?: string | null,
) {
  try {
    addLog({
      dbUserId: user.dbUserId,
      action,
      key,
      detail,
      source,
      ip,
    })
  } catch (err) {
    console.error('[log] failed to write log:', err)
  }
}
