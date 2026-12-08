/**
 * OnyxBase — V3 developer database features (one engine, two interfaces).
 *
 * Everything in this module is a thin layer over the SAME V8 Fusion engine
 * the website, REST API and Telegram bot already use — records as records,
 * Telegram documents as the durable transport. No new services, no second
 * database:
 *
 *   - WEBHOOKS   event-driven HTTP callbacks with HMAC-SHA256 signatures,
 *                retries and a capped delivery log (records in __webhooks__
 *                + __webhook_log__)
 *   - BACKUPS    full-account snapshots as one gzipped Telegram document
 *                (registry in __backups__), listable + restorable (merge or
 *                replace), with automatic retention trimming
 *   - HISTORY    per-key version ring (capped) in __history__ — inspect and
 *                restore previous values
 *   - TTL SWEEP   bulk expiry sweep (lazy expiry also happens on every read)
 *   - SEARCH     key/value/tag search over the engine scan
 *   - BULK OPS   batched set/delete with ONE durability gate
 *
 * System collections (never versioned/hooked): __history__, __tables__,
 * __buckets__, __backups__, __webhooks__, __webhook_log__,
 * __telegram_bindings__.
 */

import type { AuthenticatedUser } from '@/lib/auth'
import { detectValueType } from '@/lib/auth'
import {
  findRecord,
  listRecordsAsync,
  upsertRecord,
  upsertRecordsBulk,
  deleteRecord,
  resolveChatId,
  resolveBotToken,
  resolveBotApiBaseUrl,
  flushAccountSync,
  listCollections,
  SYSTEM_COLLECTION_NAMES,
  type HistoryVersionEntry,
} from '@/lib/data-store'
import {
  sendGzippedJsonDocument,
  downloadJsonDocument,
  deleteTelegramMessageQuiet,
} from '@/lib/telegram'

/** Collections that are bookkeeping — never versioned, never hook-fired. */
export const SYSTEM_COLLECTIONS = SYSTEM_COLLECTION_NAMES

export type HistoryVersion = HistoryVersionEntry

// ─── Webhooks ────────────────────────────────────────────────────────────────

export const WEBHOOK_EVENTS = [
  'record.set',
  'record.delete',
  'file.upload',
  'token.use',
  'token.revoke',
  'backup.create',
  'backup.restore',
  'webhook.test',
] as const
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number]

export interface WebhookRecord {
  id: string
  url: string
  secret: string
  events: string[]
  active: boolean
  createdAt: string
  lastFiredAt?: string | null
  lastStatus?: number | null
  lastError?: string | null
}

const WEBHOOKS_COLLECTION = '__webhooks__'
const WEBHOOK_LOG_COLLECTION = '__webhook_log__'
const WEBHOOK_LOG_KEEP = 100

function webhookKey(id: string): string {
  return `hook_${id}`
}

/** Parse a __webhooks__ record value into a WebhookRecord. */
function parseWebhook(raw: string): WebhookRecord | null {
  try {
    const v = JSON.parse(raw) as WebhookRecord
    if (!v || typeof v.id !== 'string' || typeof v.url !== 'string') return null
    return v
  } catch {
    return null
  }
}

export async function listWebhooks(user: AuthenticatedUser): Promise<WebhookRecord[]> {
  const rows = await listRecordsAsync(user.dbUserId, WEBHOOKS_COLLECTION)
  return rows
    .map((r) => parseWebhook(r.value))
    .filter((w): w is WebhookRecord => !!w)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
}

export async function createWebhook(
  user: AuthenticatedUser,
  opts: { url: string; events: string[]; secret?: string; active?: boolean },
): Promise<WebhookRecord> {
  if (!/^https?:\/\//i.test(opts.url)) throw new Error('Webhook URL must be http(s).')
  const id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
  const hook: WebhookRecord = {
    id,
    url: opts.url,
    secret: opts.secret || `whsec_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`,
    events: opts.events.length > 0 ? opts.events : [...WEBHOOK_EVENTS],
    active: opts.active !== false,
    createdAt: new Date().toISOString(),
  }
  upsertRecord(user.dbUserId, user.userId, {
    collection: WEBHOOKS_COLLECTION,
    key: webhookKey(id),
    value: JSON.stringify(hook),
    valueType: 'object',
  })
  void flushAccountSync(user.userId)
  return hook
}

export async function updateWebhook(
  user: AuthenticatedUser,
  id: string,
  patch: { url?: string; events?: string[]; active?: boolean },
): Promise<WebhookRecord | null> {
  const rec = findRecord(user.dbUserId, WEBHOOKS_COLLECTION, webhookKey(id))
  const hook = rec ? parseWebhook(rec.value) : null
  if (!hook) return null
  if (patch.url && /^https?:\/\//i.test(patch.url)) hook.url = patch.url
  if (patch.events && patch.events.length > 0) hook.events = patch.events
  if (patch.active !== undefined) hook.active = patch.active
  upsertRecord(user.dbUserId, user.userId, {
    collection: WEBHOOKS_COLLECTION,
    key: webhookKey(id),
    value: JSON.stringify(hook),
    valueType: 'object',
  })
  void flushAccountSync(user.userId)
  return hook
}

export async function deleteWebhook(user: AuthenticatedUser, id: string): Promise<boolean> {
  const removed = deleteRecord(user.dbUserId, WEBHOOKS_COLLECTION, webhookKey(id))
  if (removed) void flushAccountSync(user.userId)
  return !!removed
}

/** HMAC-SHA256 signature of the body with the webhook's secret (hex). */
async function signBody(secret: string, body: string): Promise<string> {
  const { createHmac } = await import('node:crypto')
  return createHmac('sha256', secret).update(body, 'utf8').digest('hex')
}

/** Capped delivery log (one record per attempt). */
function logDelivery(user: AuthenticatedUser, entry: unknown): void {
  try {
    upsertRecord(user.dbUserId, user.userId, {
      collection: WEBHOOK_LOG_COLLECTION,
      key: `dlv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      value: JSON.stringify(entry),
      valueType: 'object',
    })
  } catch {
    /* best-effort log */
  }
}

async function pruneDeliveryLog(user: AuthenticatedUser): Promise<void> {
  try {
    const rows = await listRecordsAsync(user.dbUserId, WEBHOOK_LOG_COLLECTION)
    if (rows.length <= WEBHOOK_LOG_KEEP) return
    const excess = rows.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)).slice(0, rows.length - WEBHOOK_LOG_KEEP)
    for (const r of excess) {
      deleteRecord(user.dbUserId, WEBHOOK_LOG_COLLECTION, r.key)
    }
  } catch {
    /* best-effort prune */
  }
}

async function deliverOnce(
  hook: WebhookRecord,
  event: string,
  body: string,
  signature: string,
): Promise<{ status: number | null; error: string | null; ms: number }> {
  const t0 = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    const res = await fetch(hook.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-onyx-event': event,
        'x-onyx-signature': `sha256=${signature}`,
        'user-agent': 'OnyxBase-Webhook/1',
      },
      body,
      signal: controller.signal,
    })
    return { status: res.status, error: null, ms: Date.now() - t0 }
  } catch (err) {
    return { status: null, error: err instanceof Error ? err.message.slice(0, 200) : String(err), ms: Date.now() - t0 }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Fire an event to every active webhook subscribed to it. Fire-and-forget
 * with 2 retries (1s/4s backoff) while the instance is warm; each attempt is
 * logged into the capped delivery log. Never throws.
 */
export function fireWebhook(user: AuthenticatedUser, event: WebhookEvent, data: unknown): void {
  void (async () => {
    try {
      const hooks = (await listWebhooks(user)).filter(
        (h) => h.active && (h.events.includes(event) || h.events.includes('*')),
      )
      if (hooks.length === 0) return
      const body = JSON.stringify({
        event,
        account: user.userId,
        ts: new Date().toISOString(),
        data,
      })
      for (const hook of hooks) {
        const signature = await signBody(hook.secret, body)
        let ok = false
        let last: Awaited<ReturnType<typeof deliverOnce>> | null = null
        for (let attempt = 0; attempt < 3 && !ok; attempt++) {
          const res = await deliverOnce(hook, event, body, signature)
          last = res
          ok = res.status !== null && res.status >= 200 && res.status < 400
          // PER-ATTEMPT delivery log — visible immediately (the retry loop
          // can run 5s+ with backoff; callers shouldn't wait for it).
          logDelivery(user, {
            hookId: hook.id,
            event,
            url: hook.url,
            attempt: attempt + 1,
            status: res.status ?? null,
            error: res.error ?? null,
            ms: res.ms,
            ok,
            at: new Date().toISOString(),
          })
          if (!ok && attempt < 2) await new Promise((r) => setTimeout(r, attempt === 0 ? 1000 : 4000))
        }
        // Reflect the outcome on the hook record (lastFiredAt/lastStatus).
        hook.lastFiredAt = new Date().toISOString()
        hook.lastStatus = last?.status ?? null
        hook.lastError = last?.error ?? null
        upsertRecord(user.dbUserId, user.userId, {
          collection: WEBHOOKS_COLLECTION,
          key: webhookKey(hook.id),
          value: JSON.stringify(hook),
          valueType: 'object',
        })
      }
      void pruneDeliveryLog(user)
    } catch {
      /* webhooks are best-effort */
    }
  })()
}

export async function listWebhookDeliveries(
  user: AuthenticatedUser,
  limit = 50,
): Promise<Array<Record<string, unknown>>> {
  const rows = await listRecordsAsync(user.dbUserId, WEBHOOK_LOG_COLLECTION)
  return rows
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, limit)
    .map((r) => {
      try {
        return JSON.parse(r.value) as Record<string, unknown>
      } catch {
        return { raw: r.value.slice(0, 200) }
      }
    })
}

// ─── Backups (full-account snapshots as Telegram documents) ──────────────────

const BACKUPS_COLLECTION = '__backups__'
const BACKUP_MARKER = 'ONYXBASE_V3_BACKUP'
const BACKUP_KEEP = 10

export interface BackupEntry {
  id: string
  fileId: string
  messageId: number
  bytes: number
  keys: number
  collections: number
  createdAt: string
}

export async function createBackup(
  user: AuthenticatedUser,
): Promise<{ backup: BackupEntry; durable: boolean }> {
  const chatId = resolveChatId(user.dbUserId)
  const botToken = resolveBotToken(user.dbUserId)
  const botApiBaseUrl = resolveBotApiBaseUrl(user.dbUserId)
  const records = await listRecordsAsync(user.dbUserId)
  const exportable = records
    .filter((r) => !SYSTEM_COLLECTIONS.has(r.collection))
    .map((r) => [
      r.collection,
      r.key,
      r.value,
      r.valueType,
      r.tags ?? null,
      r.expiresAt ?? null,
    ])
  const payload = {
    v: 1,
    kind: 'onyxbase-backup',
    account: user.userId,
    createdAt: new Date().toISOString(),
    records: exportable,
  }
  const id = `bkp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const sent = await sendGzippedJsonDocument(
    JSON.stringify(payload),
    `onyxbase-backup-${user.userId}-${id}.json.gz`,
    `${BACKUP_MARKER}|id=${id}|keys=${exportable.length}`,
    chatId,
    botToken,
    botApiBaseUrl,
  )
  if (!sent) throw new Error('Backup upload failed (storage unavailable).')
  const entry: BackupEntry = {
    id,
    fileId: sent.fileId,
    messageId: sent.messageId,
    bytes: sent.bytes,
    keys: exportable.length,
    collections: new Set(exportable.map((r) => r[0])).size,
    createdAt: new Date().toISOString(),
  }
  upsertRecord(user.dbUserId, user.userId, {
    collection: BACKUPS_COLLECTION,
    key: `bkp_${entry.createdAt}`,
    value: JSON.stringify(entry),
    valueType: 'object',
  })
  // Retention: keep the newest BACKUP_KEEP registry rows; quietly delete the
  // Telegram documents of the ones we drop.
  const regRows = await listRecordsAsync(user.dbUserId, BACKUPS_COLLECTION)
  if (regRows.length > BACKUP_KEEP) {
    const excess = regRows.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)).slice(0, regRows.length - BACKUP_KEEP)
    for (const r of excess) {
      let msgId = 0
      try {
        msgId = (JSON.parse(r.value) as BackupEntry).messageId ?? 0
      } catch {
        /* registry row unreadable — just drop the row */
      }
      deleteRecord(user.dbUserId, BACKUPS_COLLECTION, r.key)
      if (msgId) void deleteTelegramMessageQuiet(msgId, chatId, botToken, botApiBaseUrl)
    }
  }
  const durable = await flushAccountSync(user.userId)
  fireWebhook(user, 'backup.create', { id, keys: entry.keys, bytes: entry.bytes })
  return { backup: entry, durable }
}

export async function listBackups(user: AuthenticatedUser): Promise<BackupEntry[]> {
  const rows = await listRecordsAsync(user.dbUserId, BACKUPS_COLLECTION)
  const out: BackupEntry[] = []
  for (const r of rows) {
    try {
      out.push(JSON.parse(r.value) as BackupEntry)
    } catch {
      /* skip corrupt rows */
    }
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
}

export interface RestoreResult {
  restored: number
  deleted: number
  skipped: number
  durable: boolean
}

export async function restoreBackup(
  user: AuthenticatedUser,
  backupId: string,
  opts?: { mode?: 'merge' | 'replace' },
): Promise<RestoreResult> {
  const mode = opts?.mode === 'replace' ? 'replace' : 'merge'
  const backups = await listBackups(user)
  const backup = backups.find((b) => b.id === backupId)
  if (!backup) throw new Error(`Backup ${backupId} not found.`)
  const botToken = resolveBotToken(user.dbUserId)
  const botApiBaseUrl = resolveBotApiBaseUrl(user.dbUserId)
  const text = await downloadJsonDocument(backup.fileId, botToken, botApiBaseUrl)
  if (!text) throw new Error('Backup document is unreadable (expired or missing).')
  let payload: { records?: Array<[string, string, string, string, string[] | null, string | null]> }
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error('Backup payload failed to parse.')
  }
  const incoming = (payload.records ?? []).filter(
    (r) => Array.isArray(r) && r.length >= 4 && !SYSTEM_COLLECTIONS.has(String(r[0])),
  )
  const chatId = resolveChatId(user.dbUserId)

  // Materialize current keys for the replace-mode diff + skip detection.
  const current = await listRecordsAsync(user.dbUserId)
  const currentByKey = new Map<string, { key: string; collection: string; value: string }>()
  for (const r of current) currentByKey.set(`${r.collection}~${r.key}`, r)

  const items: Array<{ collection: string; key: string; value: string; valueType: string; tags?: string[] | null | undefined; expiresAt?: string | null | undefined }> = []
  let restored = 0
  let skipped = 0
  for (const [collection, key, value, valueType, tags, expiresAt] of incoming) {
    const existing = currentByKey.get(`${collection}~${key}`)
    if (existing && existing.value === value) {
      skipped++
      continue
    }
    items.push({ collection, key, value, valueType, tags, expiresAt })
    restored++
  }
  if (items.length > 0) {
    upsertRecordsBulk(user.dbUserId, user.userId, items)
  }

  let deleted = 0
  if (mode === 'replace') {
    const incomingKeys = new Set(incoming.map(([c, k]) => `${c}~${k}`))
    for (const r of current) {
      if (SYSTEM_COLLECTIONS.has(r.collection)) continue
      if (incomingKeys.has(`${r.collection}~${r.key}`)) continue
      deleteRecord(user.dbUserId, r.collection, r.key, chatId, botToken, botApiBaseUrl)
      deleted++
    }
  }
  const durable = await flushAccountSync(user.userId)
  fireWebhook(user, 'backup.restore', { id: backupId, mode, restored, deleted })
  return { restored, deleted, skipped, durable }
}

// ─── Key version history (per-key ring in __history__) ──────────────────────

export const HISTORY_COLLECTION = '__history__'

export async function listHistory(
  user: AuthenticatedUser,
  collection: string,
  key: string,
): Promise<HistoryVersion[]> {
  const hkey = `${collection}~${key}`
  const rec = await listRecordsAsync(user.dbUserId, HISTORY_COLLECTION).then((rows) =>
    rows.find((r) => r.key === hkey),
  )
  if (!rec) return []
  try {
    return ((JSON.parse(rec.value) as { v?: HistoryVersion[] }).v ?? []).slice(0, 10)
  } catch {
    return []
  }
}

export async function restoreHistoryVersion(
  user: AuthenticatedUser,
  collection: string,
  key: string,
  versionIndex: number,
  source: string,
): Promise<{ restored: boolean; durable: boolean; value: unknown }> {
  const versions = await listHistory(user, collection, key)
  const v = versions[versionIndex]
  if (!v) throw new Error(`Version ${versionIndex} not found (have ${versions.length}).`)
  let parsed: unknown = v.value
  try {
    parsed = JSON.parse(v.value)
  } catch {
    /* keep raw */
  }
  const chatId = resolveChatId(user.dbUserId)
  const botToken = resolveBotToken(user.dbUserId)
  const botApiBaseUrl = resolveBotApiBaseUrl(user.dbUserId)
  const { record } = upsertRecord(user.dbUserId, user.userId, {
    collection,
    key,
    value: v.value,
    valueType: v.valueType,
    chatId,
    botToken,
    botApiBaseUrl,
  })
  const durable = await flushAccountSync(user.userId)
  return { restored: true, durable, value: parsed }
}

// ─── TTL sweep (lazy expiry also happens on every read) ─────────────────────

export interface SweepResult {
  swept: number
  scanned: number
  durable: boolean
}

/** Bulk-expire: tombstone every live record whose expiresAt is in the past. */
export async function sweepExpiredRecords(user: AuthenticatedUser): Promise<SweepResult> {
  const chatId = resolveChatId(user.dbUserId)
  const botToken = resolveBotToken(user.dbUserId)
  const botApiBaseUrl = resolveBotApiBaseUrl(user.dbUserId)
  const rows = await listRecordsAsync(user.dbUserId)
  const now = Date.now()
  let swept = 0
  for (const r of rows) {
    if (SYSTEM_COLLECTIONS.has(r.collection)) continue
    const exp = r.expiresAt ? Date.parse(r.expiresAt) : NaN
    if (Number.isFinite(exp) && exp < now) {
      deleteRecord(user.dbUserId, r.collection, r.key, chatId, botToken, botApiBaseUrl)
      swept++
    }
  }
  const durable = swept > 0 ? await flushAccountSync(user.userId) : true
  return { swept, scanned: rows.length, durable }
}

/** Lazy single-key expiry check used on the read paths. */
export function recordExpired(r: { expiresAt?: string | null }): boolean {
  if (!r.expiresAt) return false
  const exp = Date.parse(r.expiresAt)
  return Number.isFinite(exp) && exp < Date.now()
}

// ─── Search (key / value / tag) ─────────────────────────────────────────────

export interface SearchHit {
  key: string
  collection: string
  value: unknown
  valueType: string
  tags: string[] | null
  expiresAt: string | null
  updatedAt: string
  matchedOn: 'key' | 'value' | 'tag' | 'both' | 'collection'
}

export async function searchKeys(
  user: AuthenticatedUser,
  opts: { query?: string; collection?: string; tag?: string; limit?: number },
): Promise<SearchHit[]> {
  const limit = Math.min(Math.max(1, opts.limit ?? 50), 500)
  const needle = (opts.query ?? '').trim().toLowerCase()
  const tag = (opts.tag ?? '').trim().toLowerCase()
  const rows = await listRecordsAsync(user.dbUserId, opts.collection || undefined)
  const out: SearchHit[] = []
  for (const r of rows) {
    if (SYSTEM_COLLECTIONS.has(r.collection)) continue
    const keyHit = needle !== '' && r.key.toLowerCase().includes(needle)
    const tags = r.tags ?? null
    const tagHit = tag !== '' && !!tags?.some((x) => x.toLowerCase().includes(tag))
    const collectionHit =
      needle !== '' && !!opts.collection && r.collection.toLowerCase().includes(needle)

    // PERF (PRD §6/§8): parse the value ONCE and only when the row can
    // still match — a needle that already matched on key/tag/collection and
    // is under the limit needs no value scan at all, and a no-needle row
    // only needs the parsed value for the hit payload. The old shape parsed
    // and re-stringified EVERY row twice (O(2n) JSON round-trips per query).
    let parsed: unknown = r.value
    let valueHit = false
    if (needle !== '') {
      try {
        parsed = JSON.parse(r.value)
        valueHit = JSON.stringify(parsed).toLowerCase().includes(needle)
      } catch {
        valueHit = r.value.toLowerCase().includes(needle)
      }
    } else if (tag === '') {
      // No filter at all: parse lazily only for rows we will RETURN.
      if (out.length < limit) {
        try {
          parsed = JSON.parse(r.value)
        } catch {
          /* keep raw */
        }
      }
    }
    if (needle || tag) {
      if (!keyHit && !valueHit && !tagHit && !collectionHit) continue
    }
    out.push({
      key: r.key,
      collection: r.collection,
      value: parsed,
      valueType: r.valueType,
      tags,
      expiresAt: r.expiresAt ?? null,
      updatedAt: r.updatedAt,
      matchedOn:
        (keyHit || tagHit || collectionHit) && valueHit
          ? 'both'
          : keyHit || tagHit || collectionHit
            ? keyHit || tagHit
              ? 'key'
              : 'collection'
            : 'value',
    })
    if (out.length >= limit) break
  }
  return out
}

// ─── Bulk operations (one durability gate) ──────────────────────────────────

export interface BulkOp {
  op: 'set' | 'del'
  collection?: string
  key: string
  value?: unknown
  ttlMinutes?: number | null
  tags?: string[] | null
}

export interface BulkResult {
  applied: number
  errors: Array<{ key: string; error: string }>
  durable: boolean
}

export async function bulkOps(
  user: AuthenticatedUser,
  ops: BulkOp[],
  source = 'api',
): Promise<BulkResult> {
  const errors: Array<{ key: string; error: string }> = []
  const sets: Array<{ collection: string; key: string; value: string; valueType: string; tags?: string[] | null | undefined; expiresAt?: string | null | undefined }> = []
  const dels: Array<{ collection: string; key: string }> = []
  for (const o of ops.slice(0, 1000)) {
    try {
      const collection = o.collection || 'default'
      if (!o.key || typeof o.key !== 'string') throw new Error('key required')
      if (o.op === 'set') {
        if (o.value === undefined) throw new Error('value required for set')
        const valueType = detectValueType(o.value)
        sets.push({
          collection,
          key: o.key,
          value: JSON.stringify(o.value ?? null),
          valueType,
          // undefined = preserve on update (same semantics as setKey).
          tags: o.tags && o.tags.length > 0 ? o.tags : undefined,
          expiresAt:
            o.ttlMinutes && o.ttlMinutes > 0
              ? new Date(Date.now() + o.ttlMinutes * 60_000).toISOString()
              : undefined,
        })
      } else if (o.op === 'del') {
        dels.push({ collection, key: o.key })
      } else {
        throw new Error(`unknown op ${o.op}`)
      }
    } catch (err) {
      errors.push({ key: o.key ?? '?', error: err instanceof Error ? err.message : String(err) })
    }
  }
  const chatId = resolveChatId(user.dbUserId)
  const botToken = resolveBotToken(user.dbUserId)
  const botApiBaseUrl = resolveBotApiBaseUrl(user.dbUserId)
  let applied = 0
  if (sets.length > 0) {
    applied += upsertRecordsBulk(user.dbUserId, user.userId, sets)
  }
  for (const d of dels) {
    const removed = deleteRecord(user.dbUserId, d.collection, d.key, chatId, botToken, botApiBaseUrl)
    if (removed) applied++
  }
  const durable = applied > 0 ? await flushAccountSync(user.userId) : true
  if (applied > 0) {
    fireWebhook(user, 'record.set', { via: 'bulk', applied, sets: sets.length, deletes: dels.filter((d) => applied).length, source })
  }
  return { applied, errors, durable }
}

/** Collection usage stats for the analytics surfaces. */
export function collectionStats(user: AuthenticatedUser): Array<{
  name: string
  records: number
  createdAt: string
  isSystem: boolean
}> {
  return listCollections(user.dbUserId)
    .map((c) => ({ ...c, isSystem: SYSTEM_COLLECTIONS.has(c.name) }))
    .sort((a, b) => (a.records === b.records ? a.name.localeCompare(b.name) : b.records - a.records))
}
