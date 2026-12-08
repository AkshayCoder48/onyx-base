/**
 * OnyxBase V5 — KV engine (docs/v5-contract.md §1-6).
 *
 * V8 'Fusion' bridge (V2): every data operation below rides the SAME V8
 * engine as the website, the /v1 APIs and the Telegram bot via
 * ./bridge — v5 owners map onto main-store accounts, their legacy v5_kv rows
 * are imported once, and NO kv-delta / mirror / snapshot documents are
 * uploaded for their writes anymore (the v5-delta Telegram channel is
 * retired). The legacy SQLite path below remains ONLY as a fail-safe for
 * when the main store is unusable.
 *
 * Legacy notes (still true for the fallback path): authoritative SQLite
 * upserts in ONE atomic batch; per-key hot cache with event-driven
 * invalidation; transactionally maintained live counters. Values ≤ 256 KB.
 */

import { v5db, nowMs, num } from './db'
import { emitEvent, registerCacheSweep } from './events'
import { bridgeFor, isOwnerBridged } from './bridge'
import { setKey, getKeyWithRehydrate, deleteKey, setKeysBulk, listKeys } from '@/lib/kv'
import { listCollections } from '@/lib/data-store'

export const MAX_VALUE_BYTES = 256 * 1024

export interface KvRow {
  key: string
  collection: string
  value: unknown
  updatedAt: number
}

/** ISO timestamp → v5 contract's ms number (never NaN). */
function toMs(iso: string | undefined): number {
  const t = Date.parse(iso ?? '')
  return Number.isFinite(t) ? t : Date.now()
}

// ─── V8 'Fusion' bridged path ───────────────────────────────────────────────

async function kvGetV8(owner: string, key: string, collection: string): Promise<KvRow | null> {
  const b = await bridgeFor(owner)
  if (!b) return null
  const view = await getKeyWithRehydrate(b, key, collection)
  if (!view) return null
  return { key: view.key, collection: view.collection, value: view.value, updatedAt: toMs(view.updatedAt) }
}

async function kvSetV8(owner: string, key: string, value: unknown, collection: string): Promise<KvRow> {
  const b = await bridgeFor(owner)
  if (!b) throw new Error('bridge unavailable')
  const r = await setKey(b, { key, collection, json: value, source: 'api' })
  void emitEvent(owner, 'KV_SET', `${collection}/${key}`, { key, collection })
  return { key: r.key, collection: r.collection, value, updatedAt: toMs(r.updatedAt) }
}

async function kvSetBatchV8(
  owner: string,
  items: Array<{ key: string; value: unknown }>,
  collection: string,
): Promise<number> {
  const b = await bridgeFor(owner)
  if (!b) throw new Error('bridge unavailable')
  const { results } = await setKeysBulk(
    b,
    items.map((i) => ({ key: i.key, collection, value: i.value })),
    'api',
  )
  const count = results.filter((r) => r.ok).length
  void emitEvent(owner, 'BATCH_SET', `${collection}/*`, { count, collection })
  return count
}

async function kvDeleteV8(owner: string, key: string, collection: string): Promise<boolean> {
  const b = await bridgeFor(owner)
  if (!b) throw new Error('bridge unavailable')
  const r = await deleteKey(b, key, collection, 'api')
  void emitEvent(owner, 'KV_DELETED', `${collection}/${key}`, { key, collection })
  return r.removed
}

async function kvPageV8(
  owner: string,
  opts: { collection?: string; prefix?: string; limit?: number; offset?: number },
): Promise<KvPage> {
  const collection = opts.collection || 'default'
  const limit = Math.min(Math.max(1, opts.limit ?? 100), 1000)
  const offset = Math.max(0, opts.offset ?? 0)
  const prefix = opts.prefix || ''
  const b = await bridgeFor(owner)
  if (!b) throw new Error('bridge unavailable')
  const rows = await listKeys(b, collection)
  const filtered = prefix ? rows.filter((r) => r.key.startsWith(prefix)) : rows
  const slice = filtered.slice(offset, offset + limit)
  return {
    items: slice.map((r) => ({ key: r.key, value: r.value, updatedAt: toMs(r.updatedAt) })),
    total: filtered.length,
    limit,
    offset,
    hasMore: offset + slice.length < filtered.length,
  }
}

async function kvCollectionsV8(owner: string): Promise<Array<{ collection: string; live: number }>> {
  const b = await bridgeFor(owner)
  if (!b) throw new Error('bridge unavailable')
  return listCollections(b.dbUserId).map((c) => ({ collection: c.name, live: c.records }))
}

async function kvStatsV8(owner: string): Promise<Record<string, number>> {
  const b = await bridgeFor(owner)
  if (!b) throw new Error('bridge unavailable')
  const out: Record<string, number> = {}
  for (const c of listCollections(b.dbUserId)) out[`kv:${c.name}:live`] = c.records
  return out
}

// ─── Public API (V8 bridge first, legacy fail-safe) ─────────────────────────

export async function kvGet(owner: string, key: string, collection = 'default'): Promise<KvRow | null> {
  try {
    const row = await kvGetV8(owner, key, collection)
    if (row !== null) return row
    // Bridge resolved but the key is absent in the engine — a legitimate miss
    // (never fall through to SQLite, which would resurrect pre-bridge rows).
    if (isOwnerBridged(owner)) return null
  } catch {
    /* bridge failure — legacy fail-safe below */
  }
  return kvGetLegacy(owner, key, collection)
}

export async function kvSet(
  owner: string,
  key: string,
  value: unknown,
  collection = 'default',
): Promise<KvRow> {
  const json = JSON.stringify(value ?? null)
  if (Buffer.byteLength(json, 'utf8') > MAX_VALUE_BYTES) {
    throw Object.assign(new Error('Value exceeds the 256 KB KV limit — use the blob API for large payloads.'), {
      code: 'PAYLOAD_TOO_LARGE',
    })
  }
  try {
    return await kvSetV8(owner, key, value, collection)
  } catch {
    /* bridge failure — legacy fail-safe below */
  }
  return kvSetLegacy(owner, key, value, collection)
}

export async function kvSetBatch(
  owner: string,
  items: Array<{ key: string; value: unknown }>,
  collection = 'default',
): Promise<number> {
  if (items.length === 0) return 0
  if (items.length > 500) {
    throw Object.assign(new Error('Batch limited to 500 items.'), { code: 'VALIDATION_ERROR' })
  }
  try {
    return await kvSetBatchV8(owner, items, collection)
  } catch {
    /* bridge failure — legacy fail-safe below */
  }
  return kvSetBatchLegacy(owner, items, collection)
}

export async function kvDelete(owner: string, key: string, collection = 'default'): Promise<boolean> {
  try {
    return await kvDeleteV8(owner, key, collection)
  } catch {
    /* bridge failure — legacy fail-safe below */
  }
  return kvDeleteLegacy(owner, key, collection)
}

export interface KvPage {
  items: Array<{ key: string; value: unknown; updatedAt: number }>
  total: number
  limit: number
  offset: number
  hasMore: boolean
}

export async function kvPage(
  owner: string,
  opts: { collection?: string; prefix?: string; limit?: number; offset?: number },
): Promise<KvPage> {
  try {
    // Every collection bridges — v5_blobmeta (the blob subsystem's manifest /
    // part rows) included: once imported they are plain engine records.
    return await kvPageV8(owner, opts)
  } catch {
    /* bridge failure — legacy fail-safe below */
  }
  return kvPageLegacy(owner, opts)
}

export async function kvCollections(owner: string): Promise<Array<{ collection: string; live: number }>> {
  try {
    return await kvCollectionsV8(owner)
  } catch {
    /* bridge failure — legacy fail-safe below */
  }
  return kvCollectionsLegacy(owner)
}

export async function kvStats(owner: string): Promise<Record<string, number>> {
  try {
    return await kvStatsV8(owner)
  } catch {
    /* bridge failure — legacy fail-safe below */
  }
  return kvStatsLegacy(owner)
}

export { isOwnerBridged }

// ─── Legacy fail-safe path (SQLite + Telegram delta/mirror channels) ────────
//
// Kept verbatim as the degradation path when the main store is unavailable:
// the v5 REST contract stays servable (SQLite local truth + the legacy
// Telegram channels) instead of hard-failing.

/** Fire-and-forget Telegram backup mirror (best-effort, never in-request).
 *  The v5_blobmeta collection is EXEMPT: its durability rides the small
 *  blobs-snapshot channel — one audit message per uploaded file part was
 *  flooding Telegram and delaying the parts themselves. */
function mirrorKv(owner: string, collection: string, key: string, value: unknown, op: 'SET' | 'DELETE'): void {
  try {
    if (collection === 'v5_blobmeta') return
    void import('./mirror').then(({ queueKvMirror, isV5MirrorActive }) => {
      if (!isV5MirrorActive()) return
      queueKvMirror({
        owner,
        collection,
        key,
        value,
        valueType: Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value,
        updatedAt: Date.now(),
        op,
      })
    })
  } catch {
    /* mirror optional */
  }
}

/** Fire-and-forget kv-delta upload (the FAST convergence channel — KBs,
 * ~1-2s) after every regular KV write/delete. v5_blobmeta rides the blobs
 * channel instead, so it does not trigger this. */
function queueDelta(collection: string): void {
  if (collection === 'v5_blobmeta') return
  try {
    void import('./backup').then(({ queueKvDeltaSnapshot }) => queueKvDeltaSnapshot())
  } catch {
    /* delta optional */
  }
}

/** v5_blobmeta deletes ride the blobs-snapshot metaDel list — record the key
 * so the next blobs snapshot propagates the delete cross-instance fast. */
function noteMetaDelete(owner: string, collection: string, key: string): void {
  if (collection !== 'v5_blobmeta') return
  try {
    void import('./backup').then(({ noteBlobMetaDelete }) => noteBlobMetaDelete(owner, key))
  } catch {
    /* best-effort */
  }
}

// Register the collection sweep used by BATCH_SET invalidation (no import cycle).
registerCacheSweep((owner, collection) => {
  const prefix = `${owner}\u0000${collection}\u0000`
  for (const k of cache.keys()) {
    if (k.startsWith(prefix)) cache.delete(k)
  }
})

interface CacheEntry {
  row: KvRow | null
  expires: number
}

const CACHE_TTL_MS = 30_000
const globalForCache = globalThis as unknown as { __v5KvCache?: Map<string, CacheEntry> }
const cache: Map<string, CacheEntry> = (globalForCache.__v5KvCache ??= new Map())

function ck(owner: string, collection: string, key: string): string {
  return `${owner}\u0000${collection}\u0000${key}`
}

/** Event-driven invalidation (called by emitEvent for KV_* types). */
export function invalidateKey(owner: string, collection: string, key: string): void {
  cache.delete(ck(owner, collection, key))
}

/** Drop the whole hot cache — called after snapshot restores write straight
 * to SQLite, so reads never serve a pre-restore row or cached negative. */
export function clearKvCache(): void {
  cache.clear()
}

function rowToKv(row: Record<string, unknown>, collection: string, key: string): KvRow {
  let value: unknown = null
  try {
    value = JSON.parse(String(row.value))
  } catch {
    value = String(row.value)
  }
  return { key, collection, value, updatedAt: num(row.updated_at) }
}

async function kvGetLegacy(owner: string, key: string, collection = 'default'): Promise<KvRow | null> {
  const k = ck(owner, collection, key)
  const hit = cache.get(k)
  if (hit && hit.expires > Date.now()) return hit.row
  const db = await v5db()
  const lookup = async () =>
    (
      await db.execute({
        sql: `SELECT value, updated_at FROM v5_kv WHERE owner = ? AND collection = ? AND key = ? AND deleted_at IS NULL LIMIT 1`,
        args: [owner, collection, key],
      })
    ).rows
  let rows = await lookup()
  if (rows.length === 0) {
    // Cross-instance freshness (file mode): the key may live on an instance
    // that booted after this one wrote it. One rate-limited probe + retry
    // before caching a negative result.
    try {
      const { ensureFreshness } = await import('./sync')
      await ensureFreshness()
      rows = await lookup()
    } catch {
      /* best-effort */
    }
  }
  const row = rows.length > 0 ? rowToKv(rows[0] as Record<string, unknown>, collection, key) : null
  cache.set(k, { row, expires: Date.now() + CACHE_TTL_MS })
  return row
}

function assertValueSize(json: string): void {
  if (Buffer.byteLength(json, 'utf8') > MAX_VALUE_BYTES) {
    throw Object.assign(new Error('Value exceeds the 256 KB KV limit — use the blob API for large payloads.'), {
      code: 'PAYLOAD_TOO_LARGE',
    })
  }
}

async function kvSetLegacy(
  owner: string,
  key: string,
  value: unknown,
  collection = 'default',
): Promise<KvRow> {
  const json = JSON.stringify(value ?? null)
  assertValueSize(json)
  const now = nowMs()
  const db = await v5db()
  // Atomic: upsert + counter maintenance in one write batch.
  await db.batch(
    [
      {
        sql: `INSERT INTO v5_kv (owner, collection, key, value, size, created_at, updated_at, deleted_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
              ON CONFLICT(owner, collection, key) DO UPDATE SET
                value = excluded.value, size = excluded.size, updated_at = excluded.updated_at, deleted_at = NULL`,
        args: [owner, collection, key, json, Buffer.byteLength(json, 'utf8'), now, now],
      },
      {
        sql: `INSERT INTO v5_counters (owner, name, value, updated_at)
              VALUES (?, ?, 1, ?)
              ON CONFLICT(owner, name) DO UPDATE SET value = value + 1, updated_at = excluded.updated_at`,
        args: [owner, `kv:${collection}:live`, now],
      },
    ],
    'write',
  )
  const row: KvRow = { key, collection, value, updatedAt: now }
  cache.set(ck(owner, collection, key), { row, expires: Date.now() + CACHE_TTL_MS })
  void emitEvent(owner, 'KV_SET', `${collection}/${key}`, { key, collection })
  mirrorKv(owner, collection, key, value, 'SET')
  queueDelta(collection)
  return row
}

async function kvSetBatchLegacy(
  owner: string,
  items: Array<{ key: string; value: unknown }>,
  collection = 'default',
): Promise<number> {
  if (items.length === 0) return 0
  const now = nowMs()
  const db = await v5db()
  const stmts = items.map((item) => {
    const json = JSON.stringify(item.value ?? null)
    assertValueSize(json)
    return {
      sql: `INSERT INTO v5_kv (owner, collection, key, value, size, created_at, updated_at, deleted_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
            ON CONFLICT(owner, collection, key) DO UPDATE SET
              value = excluded.value, size = excluded.size, updated_at = excluded.updated_at, deleted_at = NULL`,
      args: [owner, collection, item.key, json, Buffer.byteLength(json, 'utf8'), now, now],
    }
  })
  stmts.push({
    sql: `INSERT INTO v5_counters (owner, name, value, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(owner, name) DO UPDATE SET value = value + ?, updated_at = excluded.updated_at`,
    args: [owner, `kv:${collection}:live`, items.length, now, items.length],
  })
  await db.batch(stmts, 'write')
  for (const item of items) {
    cache.set(ck(owner, collection, item.key), {
      row: { key: item.key, collection, value: item.value, updatedAt: now },
      expires: Date.now() + CACHE_TTL_MS,
    })
  }
  void emitEvent(owner, 'BATCH_SET', `${collection}/*`, { count: items.length, collection })
  queueDelta(collection)
  return items.length
}

async function kvDeleteLegacy(owner: string, key: string, collection = 'default'): Promise<boolean> {
  const now = nowMs()
  const db = await v5db()

  // RESURRECTION-PROOF DELETE (deterministic deletes over eventually-
  // consistent instances): a plain `UPDATE ... WHERE deleted_at IS NULL`
  // no-ops on an instance that hasn't converged the row yet — the row then
  // arrives via that instance's kv-delta and the id RESURRECTS. Instead:
  //   1. live row        → soft-delete as before (updated_at = now),
  //   2. row absent      → INSERT a tombstone row (deleted_at = now). A
  //      later-arriving create delta has an OLDER updated_at and loses to
  //      the merge guard (`excluded.updated_at >= v5_kv.updated_at`), so the
  //      id stays deleted everywhere once the tombstone's delta applies.
  // Idempotent: an already-deleted row is left untouched.
  const existing = await db.execute({
    sql: `SELECT deleted_at FROM v5_kv WHERE owner = ? AND collection = ? AND key = ? LIMIT 1`,
    args: [owner, collection, key],
  })
  const hadRow = existing.rows.length > 0
  const wasLive = hadRow && (existing.rows[0] as Record<string, unknown>).deleted_at === null

  let deleted = false
  if (hadRow) {
    const rs = await db.execute({
      sql: `UPDATE v5_kv SET deleted_at = ?, updated_at = ? WHERE owner = ? AND collection = ? AND key = ? AND deleted_at IS NULL`,
      args: [now, now, owner, collection, key],
    })
    deleted = rs.rowsAffected > 0
  } else {
    // Absent locally (never converged, or genuinely unknown) — plant the
    // tombstone so no in-flight create can resurrect it.
    await db.execute({
      sql: `INSERT OR IGNORE INTO v5_kv (owner, collection, key, value, size, created_at, updated_at, deleted_at)
            VALUES (?, ?, ?, 'null', 4, ?, ?, ?)`,
      args: [owner, collection, key, now, now, now],
    })
    deleted = true
  }
  if (wasLive && deleted) {
    await db.execute({
      sql: `INSERT INTO v5_counters (owner, name, value, updated_at)
            VALUES (?, ?, -1, ?)
            ON CONFLICT(owner, name) DO UPDATE SET value = MAX(0, value - 1), updated_at = excluded.updated_at`,
      args: [owner, `kv:${collection}:live`, now],
    })
  }
  cache.set(ck(owner, collection, key), { row: null, expires: Date.now() + CACHE_TTL_MS })
  void emitEvent(owner, 'KV_DELETED', `${collection}/${key}`, { key, collection })
  mirrorKv(owner, collection, key, null, 'DELETE')
  noteMetaDelete(owner, collection, key)
  queueDelta(collection)
  return deleted || !hadRow
}

async function kvPageLegacy(
  owner: string,
  opts: { collection?: string; prefix?: string; limit?: number; offset?: number },
): Promise<KvPage> {
  const collection = opts.collection || 'default'
  const limit = Math.min(Math.max(1, opts.limit ?? 100), 1000)
  const offset = Math.max(0, opts.offset ?? 0)
  const prefix = opts.prefix || ''
  const db = await v5db()
  const like = `${prefix.replace(/[%_\\]/g, (m) => '\\' + m)}%`
  const where = `owner = ? AND collection = ? AND deleted_at IS NULL AND key LIKE ? ESCAPE '\\'`
  const countRs = await db.execute({
    sql: `SELECT COUNT(*) AS n FROM v5_kv WHERE ${where}`,
    args: [owner, collection, like],
  })
  const total = num((countRs.rows[0] as Record<string, unknown>)?.n)
  const rs = await db.execute({
    sql: `SELECT key, value, updated_at FROM v5_kv WHERE ${where} ORDER BY key LIMIT ? OFFSET ?`,
    args: [owner, collection, like, limit, offset],
  })
  const items = rs.rows.map((r) => {
    const row = r as Record<string, unknown>
    let value: unknown = null
    try {
      value = JSON.parse(String(row.value))
    } catch {
      value = String(row.value)
    }
    return { key: String(row.key), value, updatedAt: num(row.updated_at) }
  })
  return { items, total, limit, offset, hasMore: offset + items.length < total }
}

async function kvCollectionsLegacy(owner: string): Promise<Array<{ collection: string; live: number }>> {
  const db = await v5db()
  const rs = await db.execute({
    sql: `SELECT collection, COUNT(*) AS n FROM v5_kv WHERE owner = ? AND deleted_at IS NULL GROUP BY collection ORDER BY collection`,
    args: [owner],
  })
  return rs.rows.map((r) => {
    const row = r as Record<string, unknown>
    return { collection: String(row.collection), live: num(row.n) }
  })
}

async function kvStatsLegacy(owner: string): Promise<Record<string, number>> {
  const db = await v5db()
  const rs = await db.execute({
    sql: `SELECT name, value FROM v5_counters WHERE owner = ?`,
    args: [owner],
  })
  const out: Record<string, number> = {}
  for (const r of rs.rows) {
    const row = r as Record<string, unknown>
    out[String(row.name)] = num(row.value)
  }
  return out
}
