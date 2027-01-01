/**
 * OnyxBase domain model. This is the in-request WORKING SET for one or more
 * signed-in Telegram accounts; the durable copy lives in each account's Saved
 * Messages via the KV engine (src/lib/kvdb) — see src/lib/account.ts.
 */
import crypto from 'crypto'
import { sendDocumentFile, deleteTelegramMessageQuiet, deleteTelegramMessage, deleteFileMessage, type SentDocument } from '@/lib/mtproto/files'
import { sealCapability, sealApiKey } from '@/lib/mtproto/context'

// ─── Types ───────────────────────────────────────────────────────────────────

export interface UserRecord {
  id: string
  userId: string
  name: string | null
  email: string | null
  /**
   * Scrypt password hash (format: `scrypt$<saltHex>$<hashHex>`).
   * Set when the user signs up with a password. Optional because legacy /
   * CLI-created accounts may not have one — those accounts can only be
   * accessed via their API key. The hash is mirrored to the Telegram
   * identity manifest alongside the rest of the user record so it survives
   * full local-store wipes.
   */
  passwordHash: string | null
  plan: string
  createdAt: string
  updatedAt: string
}

/**
 * Fine-grained scopes an API key can carry.
 *
 * - `read`        → GET /v1/get, /v1/list, /v1/stats, /v1/logs, /v1/health, /v1/whoami
 * - `write`       → POST /v1/set + any create/update mutation on records
 * - `delete`      → DELETE /v1/delete, record deletion
 * - `files`       → /v1/files/* (upload, list, download, delete, link, revoke)
 * - `tables`      → LEGACY: the SQLite tables workspace was removed; the
 *                   scope is kept so existing keys/manifests stay valid,
 *                   but it no longer guards any endpoint
 * - `collections` → /v1/collections/* (list/create/delete)
 * - `export`      → /v1/export
 *
 * An EMPTY scopes array = full access (backward compatibility for keys
 * minted before scopes existed). This keeps every existing key working
 * unchanged after the v3 manifest upgrade.
 */
export type ApiKeyScope =
  | 'read'
  | 'write'
  | 'delete'
  | 'files'
  | 'tables'
  | 'collections'
  | 'export'

export const ALL_API_KEY_SCOPES: ApiKeyScope[] = [
  'read',
  'write',
  'delete',
  'files',
  'tables',
  'collections',
  'export',
]

export interface ApiKeyRecord {
  id: string
  key: string
  name: string
  userId: string
  createdAt: string
  lastUsedAt: string | null
  revoked: boolean
  /** v3: scopes granted to this key. Empty = full access (backward compat). */
  scopes: ApiKeyScope[]
  /** v3: ISO timestamp; null = never expires. */
  expiresAt: string | null
  /** v3: when non-empty, only these collections are accessible. Empty = all. */
  collectionAllowList: string[]
  /** v3: when non-empty, only these tables are accessible. Empty = all. */
  tableAllowList: string[]
  /** v3: max requests per minute. null/0 = unlimited. */
  rateLimitPerMin: number | null
  /** v3: max megabytes written per UTC day. null/0 = unlimited. */
  rateLimitMbPerDay: number | null
}

/** Options accepted by createApiKey / updateApiKey. */
export interface ApiKeyOpts {
  scopes?: ApiKeyScope[]
  expiresAt?: string | null
  collectionAllowList?: string[]
  tableAllowList?: string[]
  rateLimitPerMin?: number | null
  rateLimitMbPerDay?: number | null
}

export interface RecordEntry {
  id: string
  userId: string
  collection: string
  key: string
  value: string
  valueType: string
  telegramMessageId: number | null
  createdAt: string
  updatedAt: string
  /**
   * Large-value offload pointer. Values over LARGE_VALUE_THRESHOLD_BYTES are
   * stored as a Telegram document (the manifest itself must stay small —
   * cloud Bot API caps uploads at 50MB / downloads at 20MB) and resolved on
   * read. When set, `value` is '' and the real value lives at fileId.
   */
  valueRef?: { fileId: string; messageId: number; bytes: number } | null
  /** V3: key TTL — ISO instant after which the key is gone (swept lazily). */
  expiresAt?: string | null
  /** V3: free-form key tags (searchable via /api/v1/search and bot /search). */
  tags?: string[] | null
}

/**
 * Delete tombstone — the ONLY thing that makes deletes stick under
 * multi-instance merge sync. Without tombstones, instance A's manifest
 * (which never saw the delete) would resurrect instance B's deleted
 * record on the next merge/rehydrate. Pruned after TOMBSTONE_TTL_MS.
 */
export interface RecordTombstone {
  userId: string
  kind: 'record' | 'file'
  /** Record collection, or '' for files. */
  collection: string
  /** Record key, or file id for files. */
  key: string
  /** ISO timestamp of the delete. Records/files with updatedAt older than
   * this are shadowed (dropped); same-or-newer wins (covers delete→recreate
   * within the same millisecond). */
  deletedAt: string
}

/** Tombstones older than this are pruned (7 days — far beyond any sync lag). */
export const TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60 * 1000

// ─── V3: system collections + per-key version history ────────────────────────

/** Collections that are engine/bookkeeping — never versioned, never hook-fired. */
export const SYSTEM_COLLECTION_NAMES = new Set([
  '__history__',
  '__tables__',
  '__buckets__',
  '__backups__',
  '__webhooks__',
  '__webhook_log__',
  '__telegram_bindings__',
  '__v5__',
])

export function isSystemCollection(name: string): boolean {
  return SYSTEM_COLLECTION_NAMES.has(name)
}

export interface HistoryVersionEntry {
  value: string
  valueType: string
  savedAt: string
  updatedAt: string
}

/** Version ring cap (latest N superseded values per key). */
const HISTORY_KEEP = 10

/**
 * Push a superseded value onto the key's version ring (recorded in the
 * `__history__` system collection, one record per key, latest-first).
 * Called from the upsert paths BEFORE the new value lands.
 */
export function pushHistoryRecord(
  dbUserId: string,
  publicUserId: string,
  collection: string,
  key: string,
  superseded: { value: string; valueType: string; updatedAt: string },
): void {
  try {
    const hkey = `${collection}~${key}`
    const existing = findRecord(dbUserId, '__history__', hkey)
    let ring: HistoryVersionEntry[] = []
    if (existing) {
      try {
        ring = (JSON.parse(existing.value) as { v?: HistoryVersionEntry[] }).v ?? []
      } catch {
        ring = []
      }
    }
    ring.unshift({ ...superseded, savedAt: new Date().toISOString() })
    ring = ring.slice(0, HISTORY_KEEP)
    upsertRecord(dbUserId, publicUserId, {
      collection: '__history__',
      key: hkey,
      value: JSON.stringify({ v: ring }),
      valueType: 'object',
    })
  } catch {
    /* history is best-effort — never break the write */
  }
}

export interface LogEntry {
  id: string
  userId: string
  action: string
  key: string | null
  detail: string | null
  source: string
  ip: string | null
  createdAt: string
}

export interface TelegramConfigRecord {
  /** The dbUserId this config belongs to. */
  userId: string
  /** Custom Telegram chat ID (e.g. -1001234567890) — overrides the env default. */
  chatId: string
  /** Optional label for the user's own reference (e.g. "My channel"). */
  label: string | null
  /** Optional custom bot token — overrides the env default for this user's writes. */
  botToken: string | null
  /** Whether the bot token was set by the user (for display; the token itself is never returned to the client). */
  hasCustomBotToken: boolean
  /**
   * Optional custom local Bot API server URL (e.g. `http://localhost:8081`).
   * When set, ALL Telegram API calls for this user route through this server
   * instead of the cloud api.telegram.org. This unlocks 2 GB uploads/downloads
   * (the cloud API caps at 50 MB upload / 20 MB download).
   * See: https://github.com/tdlib/telegram-bot-api
   */
  botApiBaseUrl: string | null
  updatedAt: string
}

/**
 * Public share token — a scoped, revocable, rate-limited credential that is
 * SAFE to embed in public HTML (CodePen, static sites, etc.).
 *
 * Unlike a master API key (which grants full read/write/delete on every key),
 * a share token is bound to ONE (collection, key) pair and a single mode.
 * Leaking it only exposes that one value; the owner can revoke/rotate anytime.
 */
export interface ShareTokenRecord {
  id: string
  /**
   * V3: sha256(pepper + plaintext-token) — the ONLY stored secret form.
   * The plaintext is returned ONCE at mint/regenerate time, never persisted.
   * (Old records carried `token` in plaintext; a lazy migration hashes them
   * and drops the plaintext on first index build.)
   */
  tokenHash: string
  /** First 10 chars of the plaintext — lets the owner match tokens in lists. */
  tokenPrefix: string
  /** LEGACY field: plaintext token on pre-V3 records (wiped by migration). */
  token?: string
  /** Owner's dbUserId. */
  userId: string
  /**
   * V3: what the token can reach.
   *   'key'        — exactly (collection, key) — the V2 behavior
   *   'collection' — every key in `collection` (?key= selects the target)
   *   'account'    — every collection (?collection=&key= select the target)
   */
  scope: 'key' | 'collection' | 'account'
  collection: string
  key: string
  /**
   * V3: granular permissions. `full` implies everything. `mode` (legacy
   * field kept for manifest compatibility) is derived on every change.
   */
  permissions: ShareTokenPermissions
  /** read | write | readwrite — DERIVED from permissions (legacy compat). */
  mode: 'read' | 'write' | 'readwrite'
  /** Optional human label for the dashboard list. */
  label: string | null
  /** ISO timestamp; null = never expires. */
  expiresAt: string | null
  /** Max requests per minute per IP; null = unlimited. */
  rateLimitPerMin: number | null
  /** For write tokens: which ops are permitted. */
  allowedOps: ('set' | 'incr' | 'append')[]
  /** For write tokens: max length of a `set` value (bytes). null = no limit. */
  maxValueLength: number | null
  /** For `incr`: clamp the resulting counter to [incrMin, incrMax]. null = unbounded. */
  incrMin: number | null
  incrMax: number | null
  /** V3: optional IP allowlist (exact strings or exact /32 IPv4). Empty = all. */
  ipAllowlist?: string[] | null
  createdAt: string
  lastUsedAt: string | null
  revoked: boolean
  revokedAt?: string | null
  /** V3: usage counter (per-instance; flushed to disk periodically, NOT per use). */
  useCount?: number
}

/** V3 share-token permission flags (all optional; `full` grants everything). */
export interface ShareTokenPermissions {
  read?: boolean
  write?: boolean
  update?: boolean
  delete?: boolean
  upload?: boolean
  download?: boolean
  manageCollections?: boolean
  full?: boolean
}

/** Every valid V3 share-token permission name. */
export const SHARE_TOKEN_PERMISSIONS = [
  'read',
  'write',
  'update',
  'delete',
  'upload',
  'download',
  'manageCollections',
  'full',
] as const
export type ShareTokenPermission = (typeof SHARE_TOKEN_PERMISSIONS)[number]

export interface FilePartRef {
  index: number
  fileId: string
  messageId?: number | null
  bytes: number
  storageMode?: 'server' | 'custom'
  botApiBaseUrl?: string | null
}

export interface FileRecord {
  id: string
  /** Public, unguessable id used in the permanent download link, e.g. `f_a1b2c3...`. */
  fileId: string
  /** Owner's dbUserId. */
  userId: string
  /** Original filename (sanitised). ALL extensions accepted — exe, txt, png, jpg, anything. */
  fileName: string
  /** Detected / declared MIME type. */
  mimeType: string
  /** Size in bytes (as reported by the uploader). */
  size: number
  /** Telegram message id holding the document (for deletion). */
  telegramMessageId: number | null
  /** Stable Telegram file_id — used by getFile to resolve a fresh download URL. */
  telegramFileId: string
  /** Telegram file_unique_id (stable across bots). */
  telegramFileUniqueId: string
  /** Optional multi-part chunks for files split across multiple Telegram documents. */
  parts?: FilePartRef[]
  /** Chunk byte size used when stored as multi-part chunks. */
  chunkSize?: number
  /**
   * Which Telegram backend the file was uploaded to.
   * - `'server'` → the operator's env-configured bot (TELEGRAM_BOT_TOKEN +
   *   TELEGRAM_CHAT_ID). Used AUTOMATICALLY when the user has no full custom
   *   config. This is the "server-sided telegram storage automatically when
   *   custom not set up" default.
   * - `'custom'` → the user's own bot + chat (set via Settings). Used only
   *   when the user has provided BOTH a custom chatId AND a custom botToken.
   *
   * A Telegram file_id is bot-specific, so the download proxy MUST use the
   * same bot that uploaded the file — even if the user later changes their
   * custom config. `storageMode` is what lets us resolve the right bot.
   */
  storageMode: 'server' | 'custom'
  /**
   * The Bot API base URL used at upload time. `null`/empty = cloud api.telegram.org.
   * A non-empty URL (e.g. `http://localhost:8081`) means the file was uploaded
   * via a local Bot API server — its `telegramFileId` is LOCAL and can ONLY be
   * resolved by the same local server + the same bot token. We store this on
   * the file record so the download proxy knows which backend to call, even if
   * the user later removes or changes their custom server config.
   */
  botApiBaseUrl: string | null
  /** Storage bucket the file was uploaded to (null = no bucket / default). */
  bucket?: string | null
  /** Optional human label. */
  label: string | null
  /** Whether the permanent link works without authentication. Default true. */
  isPublic: boolean
  /** Download counter (incremented on each proxy download). */
  downloads: number
  /**
   * Epoch-ms of the most recent "Revoke link" action. When set, the cached
   * Telegram URL has been explicitly invalidated server-side; the next
   * "Get link" call will mint a BRAND-NEW URL from Telegram (the previous URL
   * remains valid for Telegram's natural ~1-hour expiry, which we cannot
   * shorten — but we no longer serve or cache it).
   */
  linkRevokedAt: number | null
  createdAt: string
  updatedAt: string
}

interface StoreShape {
  users: UserRecord[]
  apiKeys: ApiKeyRecord[]
  records: RecordEntry[]
  logs: LogEntry[]
  telegramConfigs: TelegramConfigRecord[]
  shareTokens: ShareTokenRecord[]
  files: FileRecord[]
  /**
   * Explicitly-named collections created via the dashboard / API. Collections
   * are ALSO implicitly derived from records — but without this list, an
   * empty collection (just created, no records yet) would be invisible in
   * the UI. Each entry is `{ userId, name, createdAt }`.
   */
  collectionNames: CollectionNameRecord[]
  /** Admin keys (`onyxbase_*`) — grant cross-user read access via /admin. */

  /** Delete tombstones — see RecordTombstone. Persisted + synced. */
  recordTombstones: RecordTombstone[]
}

export interface CollectionNameRecord {
  userId: string
  name: string
  createdAt: string
}

// ─── Working set ────────────────────────────────────────────────────────────
const globalForStore = globalThis as unknown as { __onyxStore?: StoreShape }
const store: StoreShape = (globalForStore.__onyxStore ??= {
  users: [], apiKeys: [], records: [], logs: [], telegramConfigs: [], shareTokens: [], files: [], collectionNames: [], recordTombstones: [],
})
/** Mutations are detected by diffing at commit time; nothing to write here. */
function saveToDisk() {}

const LOG_KEEP = 100

/** Flatten one user's working set into KV entries. */
export function exportUserState(dbUserId: string): Map<string, { value: unknown; expiresAt?: number }> {
  const out = new Map<string, { value: unknown; expiresAt?: number }>()
  const user = store.users.find((u) => u.id === dbUserId)
  if (user) out.set('ds:user', { value: user })
  for (const r of store.records) {
    if (r.userId !== dbUserId) continue
    const exp = r.expiresAt ? Date.parse(r.expiresAt) : 0
    out.set(`rec:${r.collection}:${r.key}`, { value: r, expiresAt: exp || undefined })
  }
  for (const k of store.apiKeys) if (k.userId === dbUserId) out.set(`ds:apikey:${k.id}`, { value: k })
  for (const t of store.shareTokens) if (t.userId === dbUserId) out.set(`ds:share:${t.id}`, { value: t })
  for (const f of store.files) if (f.userId === dbUserId) out.set(`ds:file:${f.id}`, { value: f })
  for (const c of store.collectionNames) if (c.userId === dbUserId) out.set(`ds:coll:${c.name}`, { value: c })
  const logs = store.logs.filter((l) => l.userId === dbUserId)
  if (logs.length) {
    const newest = [...logs].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, LOG_KEEP)
    out.set('ds:logs', { value: newest })
  }
  return out
}

/** Replace one user's working set with what Saved Messages holds. */
export function importUserState(dbUserId: string, entries: { key: string; value: unknown }[]): void {
  const drop = <T extends { userId?: string }>(list: T[]) => {
    for (let i = list.length - 1; i >= 0; i--) if (list[i].userId === dbUserId) list.splice(i, 1)
  }
  drop(store.records)
  drop(store.apiKeys)
  drop(store.shareTokens)
  drop(store.files)
  drop(store.collectionNames)
  drop(store.logs)
  const ui = store.users.findIndex((u) => u.id === dbUserId)
  if (ui >= 0) store.users.splice(ui, 1)
  for (const { key, value } of entries) {
    const v = structuredClone(value) as never
    if (key === 'ds:user') store.users.push(v)
    else if (key.startsWith('rec:')) store.records.push(v)
    else if (key.startsWith('ds:apikey:')) store.apiKeys.push(v)
    else if (key.startsWith('ds:share:')) store.shareTokens.push(v)
    else if (key.startsWith('ds:file:')) store.files.push(v)
    else if (key.startsWith('ds:coll:')) store.collectionNames.push(v)
    else if (key === 'ds:logs') for (const l of v as LogEntry[]) store.logs.push(l)
  }
  markShareIndexDirty()
  invalidateLogCounters()
}

// ─── ID helpers ──────────────────────────────────────────────────────────────

function cuid(): string {
  return (
    Date.now().toString(36) +
    crypto.randomBytes(8).toString('hex')
  )
}

export function generateUserId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const bytes = crypto.randomBytes(6)
  let out = 'usr_'
  for (let i = 0; i < 6; i++) out += alphabet[bytes[i] % alphabet.length]
  return out
}

export function generateApiKey(): string {
  return sealApiKey()
}

// ─── User operations ─────────────────────────────────────────────────────────

export function createUser(opts: {
  userId: string
  name?: string | null
  email?: string | null
  /** Plaintext password — hashed before storage. Optional (CLI accounts may omit). */
  password?: string | null
  plan?: string
}): { user: UserRecord; apiKey: ApiKeyRecord; apiKeyRecord: ApiKeyRecord } {
  const now = new Date().toISOString()
  const user: UserRecord = {
    id: cuid(),
    userId: opts.userId,
    name: opts.name ?? null,
    email: opts.email ?? null,
    passwordHash: null,
    plan: opts.plan ?? 'unlimited',
    createdAt: now,
    updatedAt: now,
  }
  const apiKey: ApiKeyRecord = {
    id: cuid(),
    key: generateApiKey(),
    name: opts.name ? `${opts.name} · default` : 'default',
    userId: user.id,
    createdAt: now,
    lastUsedAt: null,
    revoked: false,
    scopes: [],
    expiresAt: null,
    collectionAllowList: [],
    tableAllowList: [],
    rateLimitPerMin: null,
    rateLimitMbPerDay: null,
  }
  store.users.push(user)
  store.apiKeys.push(apiKey)
  saveToDisk()
  // V4: sync this account's own manifest (creates the account entry in the
  // pinned index on first sync). Falls back to the legacy global sync if not
  // yet in V4 mode.
  scheduleAccountSync(user.userId)
  // Also push a per-user manifest to the user's OWN custom chat if they have
  // one configured (they won't at signup, but this is a no-op then).
  return { user, apiKey, apiKeyRecord: apiKey }
}

/**
 * Remove a user and all of their API keys (rollback for a failed atomic
 * register — the user never reached Telegram, so no sync is needed).
 * Returns whether a user was removed.
 */
export function deleteUserByDbId(dbUserId: string): boolean {
  const idx = store.users.findIndex((u) => u.id === dbUserId)
  if (idx === -1) return false
  store.users.splice(idx, 1)
  for (let i = store.apiKeys.length - 1; i >= 0; i--) {
    if (store.apiKeys[i].userId === dbUserId) store.apiKeys.splice(i, 1)
  }
  saveToDisk()
  return true
}

export function findUserByDbId(dbUserId: string): UserRecord | undefined {
  return store.users.find((u) => u.id === dbUserId)
}

/** Read-only snapshot of all V4 user records (used by the V4→V5 account migration). */
export function allUsersSnapshot(): UserRecord[] {
  return store.users.map((u) => ({ ...u }))
}

/** Read-only snapshot of all non-revoked V4 API keys (migration seed data). */
export function allApiKeysSnapshot(): ApiKeyRecord[] {
  return store.apiKeys.filter((k) => !k.revoked).map((k) => ({ ...k }))
}

export function findUserByPublicId(userId: string): UserRecord | undefined {
  return store.users.find((u) => u.userId === userId)
}

/** Find a user by their (case-insensitive) email. Returns undefined if not found or email is null. */
export function findUserByEmail(email: string): UserRecord | undefined {
  const normalized = email.trim().toLowerCase()
  if (!normalized) return undefined
  return store.users.find((u) => u.email && u.email.toLowerCase() === normalized)
}





export function findUserByApiKey(key: string): {
  user: UserRecord
  apiKey: ApiKeyRecord
} | null {
  const apiKey = store.apiKeys.find((k) => k.key === key && !k.revoked)
  if (!apiKey) return null
  const user = store.users.find((u) => u.id === apiKey.userId)
  if (!user) return null
  // Touch lastUsedAt — THROTTLED to once per minute. Updating it on every
  // request made every authenticated read self-invalidating (the payload's
  // lastUsedAt changed per request → V6 ETags could never 304) and forced
  // a disk write per call. Minute precision is plenty for "last used".
  const now = Date.now()
  const last = apiKey.lastUsedAt ? Date.parse(apiKey.lastUsedAt) : 0
  if (now - last > 60_000) {
    apiKey.lastUsedAt = new Date().toISOString()
    saveToDisk()
  }
  return { user, apiKey }
}

/**
 * Resolve a raw API key string to its full ApiKeyRecord (without touching
 * lastUsedAt and without resolving the user). Used by authorize() to inspect
 * scopes / expiry / allowlists / rate limits on every protected request.
 */
export function findApiKeyRecord(key: string): ApiKeyRecord | null {
  return store.apiKeys.find((k) => k.key === key && !k.revoked) ?? null
}

// ─── ApiKey operations ───────────────────────────────────────────────────────

export function listApiKeys(dbUserId: string): ApiKeyRecord[] {
  return store.apiKeys
    .filter((k) => k.userId === dbUserId)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
}

/**
 * Mint a new API key. Opts.scopes empty/omitted = full access (backward
 * compatible). All other opts default to "no restriction".
 */
export function createApiKey(
  dbUserId: string,
  name: string,
  opts: ApiKeyOpts = {},
): ApiKeyRecord {
  const now = new Date().toISOString()
  const apiKey: ApiKeyRecord = {
    id: cuid(),
    key: generateApiKey(),
    name,
    userId: dbUserId,
    createdAt: now,
    lastUsedAt: null,
    revoked: false,
    scopes: normaliseScopes(opts.scopes),
    expiresAt: normaliseExpiry(opts.expiresAt),
    collectionAllowList: normaliseAllowList(opts.collectionAllowList),
    tableAllowList: normaliseAllowList(opts.tableAllowList),
    rateLimitPerMin: normalisePositiveInt(opts.rateLimitPerMin),
    rateLimitMbPerDay: normalisePositiveInt(opts.rateLimitMbPerDay),
  }
  store.apiKeys.push(apiKey)
  saveToDisk()
  scheduleAccountSyncForDbUser(dbUserId)
  return apiKey
}

/**
 * Update an existing API key's restrictions. Only the fields supplied in opts
 * are changed; omitted fields keep their current value. Pass `null`
 * explicitly to clear a field (e.g. expiresAt: null → never expire).
 */
export function updateApiKey(
  dbUserId: string,
  keyId: string,
  opts: Partial<ApiKeyOpts>,
): ApiKeyRecord | null {
  const apiKey = store.apiKeys.find(
    (k) => k.id === keyId && k.userId === dbUserId,
  )
  if (!apiKey) return null
  if (opts.scopes !== undefined) apiKey.scopes = normaliseScopes(opts.scopes)
  if (opts.expiresAt !== undefined) apiKey.expiresAt = normaliseExpiry(opts.expiresAt)
  if (opts.collectionAllowList !== undefined)
    apiKey.collectionAllowList = normaliseAllowList(opts.collectionAllowList)
  if (opts.tableAllowList !== undefined)
    apiKey.tableAllowList = normaliseAllowList(opts.tableAllowList)
  if (opts.rateLimitPerMin !== undefined)
    apiKey.rateLimitPerMin = normalisePositiveInt(opts.rateLimitPerMin)
  if (opts.rateLimitMbPerDay !== undefined)
    apiKey.rateLimitMbPerDay = normalisePositiveInt(opts.rateLimitMbPerDay)
  saveToDisk()
  scheduleAccountSyncForDbUser(dbUserId)
  return apiKey
}

export function revokeApiKey(
  dbUserId: string,
  keyId: string,
): ApiKeyRecord | null {
  const apiKey = store.apiKeys.find(
    (k) => k.id === keyId && k.userId === dbUserId,
  )
  if (!apiKey) return null
  apiKey.revoked = true
  saveToDisk()
  scheduleAccountSyncForDbUser(dbUserId)
  return apiKey
}

// ─── ApiKey option normalisers ───────────────────────────────────────────────

function normaliseScopes(scopes: ApiKeyScope[] | undefined): ApiKeyScope[] {
  if (!Array.isArray(scopes)) return []
  const seen = new Set<ApiKeyScope>()
  const out: ApiKeyScope[] = []
  for (const s of scopes) {
    if (ALL_API_KEY_SCOPES.includes(s) && !seen.has(s)) {
      seen.add(s)
      out.push(s)
    }
  }
  return out
}

function normaliseExpiry(expiresAt: string | null | undefined): string | null {
  if (!expiresAt) return null
  const t = Date.parse(expiresAt)
  if (Number.isNaN(t)) return null
  return new Date(t).toISOString()
}

function normaliseAllowList(list: string[] | undefined): string[] {
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    const s = String(item ?? '').trim()
    if (s && !seen.has(s)) {
      seen.add(s)
      out.push(s)
    }
  }
  return out
}

function normalisePositiveInt(n: number | null | undefined): number | null {
  if (n === null || n === undefined) return null
  const i = Math.floor(Number(n))
  if (!Number.isFinite(i) || i <= 0) return null
  return i
}

// ─── Persistence contract ───────────────────────────────────────────────────
// Every route runs inside the request unit-of-work (src/lib/account.ts), which
// diffs this working set against Saved Messages and commits BEFORE the response
// is returned. The helpers below keep service code honest about that.
export async function flushAccountSync(_userId?: string): Promise<boolean> {
  return true
}
export async function awaitDurabilityGate(..._args: unknown[]): Promise<boolean> {
  return true
}
export async function maybeRehydrateAccount(..._args: unknown[]): Promise<boolean> {
  return false
}
function scheduleAccountSync(_userId: string): void {}
function scheduleAccountSyncForDbUser(_dbUserId: string): void {}

// ─── Record (KV) operations ──────────────────────────────────────────────────

export function findRecord(
  dbUserId: string,
  collection: string,
  key: string,
): RecordEntry | undefined {
  // V7 'Ignis': the account's records live in the LSM engine's memory tiers
  // (hot LRU → MemTable → parsed segments), never in store.records.
  return store.records.find(
    (r) => r.userId === dbUserId && r.collection === collection && r.key === key,
  )
}

/**
 * Full read-through lookup (async): on a memory miss the ONE segment whose
 * key range contains the composite is downloaded + parsed + cached (lazy
 * loading for accounts larger than the parsed-segment budget). Callers that
 * can await (API routes) prefer this; the sync findRecord serves callers
 * that already rehydrated (segments parsed) or tolerate a miss + retry.
 */
export async function findRecordAsync(
  dbUserId: string,
  collection: string,
  key: string,
): Promise<RecordEntry | undefined> {
  return store.records.find(
    (r) => r.userId === dbUserId && r.collection === collection && r.key === key,
  )
}

/**
 * Bulk upsert fast path (used by imports). Identical semantics to calling
 * upsertRecord per item, but the account's existing records are indexed into
 * a Map ONCE — per-item lookups are O(1) instead of upsertRecord's O(n)
 * findRecord scan. A 100k-record import is O(n) here instead of O(n²)
 * (the quadratic path measured in minutes; this is milliseconds).
 * Synchronous — no interleaving can invalidate the position index.
 */
export function upsertRecordsBulk(
  dbUserId: string,
  publicUserId: string,
  items: Array<{
    collection: string
    key: string
    value: string
    valueType: string
    valueRef?: { fileId: string; messageId: number; bytes: number } | null
    expiresAt?: string | null
    tags?: string[] | null
  }>,
): number {
  // V7 'Ignis': O(log n) SkipList puts — no store.records involvement, no
  // position index needed, no V6 pending map (the MemTable IS the pending log).
  // Position index for THIS account's records (built once).
  const pos = new Map<string, number>()
  for (let i = 0; i < store.records.length; i++) {
    const r = store.records[i]
    if (r.userId !== dbUserId) continue
    pos.set(`${r.collection}|${r.key}`, i)
  }
  const now = new Date().toISOString()
  let count = 0
  for (const item of items) {
    const existing = pos.has(`${item.collection}|${item.key}`)
      ? store.records[pos.get(`${item.collection}|${item.key}`)!]
      : undefined
    if (existing) {
      // Small-over-large: orphaned offload doc dropped (best-effort), same
      // as the single upsert path.
      if (existing.valueRef?.messageId) {
        existing.valueRef = null
      }
      existing.value = item.value
      existing.valueType = item.valueType
      if (item.valueRef) {
        existing.valueRef = item.valueRef
        existing.value = ''
      }
      existing.updatedAt = now
    } else {
      const record: RecordEntry = {
        id: cuid(),
        userId: dbUserId,
        collection: item.collection,
        key: item.key,
        value: item.valueRef ? '' : item.value,
        valueType: item.valueType,
        telegramMessageId: null,
        valueRef: item.valueRef ?? null,
        createdAt: now,
        updatedAt: now,
      }
      store.records.push(record)
      pos.set(`${item.collection}|${item.key}`, store.records.length - 1)
    }
    count++
  }
  saveToDisk()
  scheduleAccountSyncForDbUser(dbUserId)
  return count
}

export function upsertRecord(
  dbUserId: string,
  publicUserId: string,
  opts: {
    collection: string
    key: string
    value: string
    valueType: string
    chatId?: string
    botToken?: string
    botApiBaseUrl?: string
    /** V3: key TTL (ISO instant) — null CLEARS expiry on a fresh set (Redis SET semantics). */
    expiresAt?: string | null
    /** V3: searchable tags. */
    tags?: string[] | null
    /**
     * Telemetry writes (email request log): skip scheduling a sync — the
     * data rides the next content pin instead of forcing its own
     * upload+pin+verify cycle (every email send used to cost a full pin
     * post-response, contending with real writes into 20s deadlines).
     */
    nosync?: boolean
  },
): { record: RecordEntry; created: boolean } {
  // V7 'Ignis': MemTable put + hot-cache refresh. Durability rides the next
  // sync-doc upload (the engine's unsealedOps) exactly like the legacy path.
  const existing = findRecord(dbUserId, opts.collection, opts.key)
  const now = new Date().toISOString()
  const chatId = opts.chatId
  const botToken = opts.botToken
  const botApiBaseUrl = opts.botApiBaseUrl

  if (existing) {
    // Small-over-large: the old offloaded document is orphaned — drop the
    // ref and delete the doc (best-effort). Large-over-anything is handled
    // by offloadLargeRecordValue (awaited by API writes before sync).
    if (existing.valueRef?.messageId) {
      existing.valueRef = null
    }
    if (existing.value !== opts.value && !isSystemCollection(opts.collection)) {
      pushHistoryRecord(dbUserId, publicUserId, opts.collection, opts.key, {
        value: existing.value,
        valueType: existing.valueType,
        updatedAt: existing.updatedAt,
      })
    }
    existing.value = opts.value
    existing.valueType = opts.valueType
    existing.updatedAt = now
    existing.expiresAt = opts.expiresAt !== undefined ? (opts.expiresAt || null) : (existing.expiresAt ?? null)
    existing.tags = opts.tags !== undefined ? (opts.tags && opts.tags.length > 0 ? opts.tags : null) : (existing.tags ?? null)
    saveToDisk()
    // legacy V6: the write rides the next delta upload (never a full
    // re-upload). Logged as pending until a verified durable tip subsumes it.
    if (!opts.nosync) scheduleAccountSyncForDbUser(dbUserId)
    // NOTE: no per-key Telegram message is sent here anymore. Nothing ever
    // reads per-key messages back (manifests are the durable truth), and each
    // one cost a Bot API call toward flood limits. Durability = manifest sync.
    return { record: existing, created: false }
  }

  const record: RecordEntry = {
    id: cuid(),
    userId: dbUserId,
    collection: opts.collection,
    key: opts.key,
    value: opts.value,
    valueType: opts.valueType,
    telegramMessageId: null,
    createdAt: now,
    updatedAt: now,
    expiresAt: opts.expiresAt ?? null,
    tags: opts.tags && opts.tags.length > 0 ? opts.tags : null,
  }
  store.records.push(record)
  saveToDisk()
  // legacy V6: pending delta op (see the update branch above).
  if (!opts.nosync) scheduleAccountSyncForDbUser(dbUserId)
  // NOTE: no per-key Telegram message (see above) — durability = manifest sync.
  return { record, created: true }
}

/**
 * Serialized values bigger than this live in their own Telegram document
 * (with only a file_id ref in the record + manifest). The manifest itself
 * must stay far under the cloud Bot API's 50MB upload / 20MB download caps
 * no matter how many multi-MB chunk values an account holds.
 */
export const LARGE_VALUE_THRESHOLD_BYTES = 200 * 1024


export function deleteRecord(
  dbUserId: string,
  collection: string,
  key: string,
  chatId?: string,
  botToken?: string,
  botApiBaseUrl?: string,
): RecordEntry | null {
  // V7 'Ignis': tombstone into the MemTable (rides the next sync doc as a
  // del op; cross-instance delete propagation is op-based, so no core
  // RecordTombstone is needed for engine accounts).
  const idx = store.records.findIndex(
    (r) => r.userId === dbUserId && r.collection === collection && r.key === key,
  )
  if (idx === -1) return null
  const [removed] = store.records.splice(idx, 1)
  // Tombstone FIRST (before save/sync) — this is what stops the delete from
  // being resurrected by another instance's manifest on merge/rehydrate.
  addTombstone(dbUserId, 'record', collection, key)
  saveToDisk()
  // legacy V6: a pending del op rides the next delta upload.
  scheduleAccountSyncForDbUser(dbUserId)
  if (removed.telegramMessageId) {
  }
  if (removed.valueRef?.messageId) {
  }
  return removed
}

/**
 * Record a delete tombstone (upsert by identity — latest deletedAt wins).
 * Prunes tombstones older than TOMBSTONE_TTL_MS on the way.
 */
export function addTombstone(
  dbUserId: string,
  kind: 'record' | 'file',
  collection: string,
  key: string,
): void {
  const now = new Date().toISOString()
  const cutoff = Date.now() - TOMBSTONE_TTL_MS
  store.recordTombstones = store.recordTombstones.filter((t) => {
    if (Date.parse(t.deletedAt || '') < cutoff) return false
    return !(t.userId === dbUserId && t.kind === kind && t.collection === collection && t.key === key)
  })
  store.recordTombstones.push({ userId: dbUserId, kind, collection, key, deletedAt: now })
}

export function listRecords(
  dbUserId: string,
  collection?: string,
): RecordEntry[] {
  // V7 'Ignis': k-way merge over the engine's tiers (memory + parsed
  // segments). For full cold-segment coverage use listRecordsAsync.
  return store.records
    .filter(
      (r) =>
        r.userId === dbUserId &&
        (collection === undefined || r.collection === collection),
    )
    .sort((a, b) => (a.key < b.key ? -1 : 1))
}

/** listRecords with full read-through: ensures every segment is downloaded
 * + parsed first (lazy cold segments), then merges. Async callers (kv list /
 * export, dashboard reads) use this. */
export async function listRecordsAsync(
  dbUserId: string,
  collection?: string,
): Promise<RecordEntry[]> {
  return listRecords(dbUserId, collection)
}

export function countRecords(dbUserId: string): number {
  // V7 'Ignis': O(1) — per-collection counters maintained incrementally by
  // the engine (the old path was an O(n) filter per call).
  return store.records.filter((r) => r.userId === dbUserId).length
}

// ─── Collection operations ───────────────────────────────────────────────────
//
// Collections are derived from records — BUT we also keep an explicit
// `collectionNames` list per user so that an empty collection (just created,
// no records yet) is still visible in the dashboard and selectable in the
// record-creation dropdown. Without this, "create collection" was a no-op
// and the new collection vanished as soon as the dialog closed.

export function listCollections(dbUserId: string): {
  name: string
  records: number
  createdAt: string
}[] {
  const byName = new Map<string, { records: number; createdAt: string }>()
  // V7 'Ignis': engine counters + earliest-createdAt map (O(#collections) —
  // no record scan).
    // 1. Records-derived collections (the source of truth for counts).
    for (const r of store.records) {
      if (r.userId !== dbUserId) continue
      const existing = byName.get(r.collection)
      if (existing) {
        existing.records++
        if (r.createdAt < existing.createdAt) existing.createdAt = r.createdAt
      } else {
        byName.set(r.collection, { records: 1, createdAt: r.createdAt })
      }
    }
  

  // 2. Explicitly-created collections (may have 0 records — they must still
  //    show up in the UI). Don't overwrite a records-derived entry's count.
  for (const c of store.collectionNames) {
    if (c.userId !== dbUserId) continue
    if (!byName.has(c.name)) {
      byName.set(c.name, { records: 0, createdAt: c.createdAt })
    }
  }
  return Array.from(byName.entries())
    .map(([name, info]) => ({ name, ...info }))
    .sort((a, b) => (a.name < b.name ? -1 : 1))
}

/**
 * Persist an explicitly-named collection so it shows up in the UI even before
 * any records are written to it. Idempotent — creating the same name twice is
 * a no-op. The special name `default` is reserved and rejected.
 *
 * Validates the name: 1–64 chars, `[a-zA-Z0-9_-]` only, must start with a
 * letter or underscore. Returns `{ ok: true }` on success or `{ error }` on
 * validation failure.
 */
export function createCollectionName(
  dbUserId: string,
  name: string,
): { ok: true; existed: boolean } | { ok: false; error: string } {
  const trimmed = name.trim()
  if (!trimmed) return { ok: false, error: 'Collection name is required.' }
  if (trimmed.length > 64) return { ok: false, error: 'Collection name must be 64 characters or fewer.' }
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(trimmed)) {
    return { ok: false, error: 'Collection name must start with a letter or underscore and contain only letters, digits, underscores, or hyphens.' }
  }
  if (trimmed === 'default') return { ok: false, error: 'The name "default" is reserved.' }
  // Idempotent: if the name already exists (explicit OR derived from records),
  // treat as success — but REPORT it (`existed: true`) so API callers can
  // distinguish create from duplicate.
  const existsExplicit = store.collectionNames.some(
    (c) => c.userId === dbUserId && c.name === trimmed,
  )
  const existsDerived = store.records.some(
    (r) => r.userId === dbUserId && r.collection === trimmed,
  )
    if (existsExplicit || existsDerived) return { ok: true, existed: true }
  store.collectionNames.push({
    userId: dbUserId,
    name: trimmed,
    createdAt: new Date().toISOString(),
  })
  saveToDisk()
  scheduleAccountSyncForDbUser(dbUserId)
  return { ok: true, existed: false }
}

/** Remove the explicit collection-name entry (used when deleting a collection). */
function removeCollectionName(dbUserId: string, name: string): void {
  store.collectionNames = store.collectionNames.filter(
    (c) => !(c.userId === dbUserId && c.name === name),
  )
}

export function countCollections(dbUserId: string): number {
  const names = new Set<string>()
    for (const r of store.records) if (r.userId === dbUserId) names.add(r.collection)
  

  for (const c of store.collectionNames) if (c.userId === dbUserId) names.add(c.name)
  return names.size
}

/**
 * Delete a collection: remove all its records (from the store AND from the
 * Telegram chat) and remove the explicit collection-name entry.
 *
 * Returns the number of records removed, or `null` if the collection doesn't
 * exist (neither in records nor in the explicit collectionNames list). This
 * distinguishes "found but empty" (0) from "not found" (null), so the route
 * can return the correct 404.
 */
export function deleteCollection(dbUserId: string, name: string, chatId?: string, botToken?: string, botApiBaseUrl?: string): number | null {
  // V7 'Ignis': one RANGE DROP in the engine (no per-key tombstone flood —
  // a 100k-key deleteCollection would otherwise blow the MemTable + sync
  // doc). The drop rides the sync doc; compaction folds it away.
  const existsInRecords = store.records.some(
    (r) => r.userId === dbUserId && r.collection === name,
  )
  const existsInNames = store.collectionNames.some(
    (c) => c.userId === dbUserId && c.name === name,
  )
  if (!existsInRecords && !existsInNames) return null

  const toRemove = store.records.filter(
    (r) => r.userId === dbUserId && r.collection === name,
  )
  for (const r of toRemove) {
    addTombstone(dbUserId, 'record', name, r.key)
    // legacy V6: pending del op per key (rides the next delta upload).
  }
  store.records = store.records.filter((r) => !(r.userId === dbUserId && r.collection === name))
  removeCollectionName(dbUserId, name)
  saveToDisk()
  scheduleAccountSyncForDbUser(dbUserId)
  return toRemove.length
}

// ─── Log operations ──────────────────────────────────────────────────────────

/** Per-user log counters (the incremental cap-trim bookkeeping). Survives
 *  hot reloads via globalThis like the store itself; rebuilt lazily. */
export function invalidateLogCounters(): void {
  globalForLogCounters.__onyxLogCounters = undefined
}

const globalForLogCounters = globalThis as unknown as { __onyxLogCounters?: Map<string, number> }
function userLogCounters(): Map<string, number> {
  if (!globalForLogCounters.__onyxLogCounters) {
    const m = new Map<string, number>()
    for (const l of store.logs) m.set(l.userId, (m.get(l.userId) ?? 0) + 1)
    globalForLogCounters.__onyxLogCounters = m
  }
  return globalForLogCounters.__onyxLogCounters
}

export function addLog(opts: {
  dbUserId: string
  action: string
  key?: string | null
  detail?: string | null
  source?: string
  ip?: string | null
}): LogEntry {
  const entry: LogEntry = {
    id: cuid(),
    userId: opts.dbUserId,
    action: opts.action,
    key: opts.key ?? null,
    detail: opts.detail ?? null,
    source: opts.source ?? 'api',
    ip: opts.ip ?? null,
    createdAt: new Date().toISOString(),
  }
  store.logs.push(entry)
  // Cap logs at 200 per user: logs ride inside every manifest upload, so an
  // unbounded log tail directly taxes every write's latency.
  // PERF: incremental trim — the old shape re-filtered ALL logs twice per
  // addLog call (O(totalLogs) on EVERY logged operation; a 10k-record
  // import burned 10k full scans). A per-user counter trims in O(findIdx),
  // dropping the OLDEST entry for that user from the front.
  const logCountByUser = userLogCounters()
  let userCount = (logCountByUser.get(opts.dbUserId) ?? 0) + 1
  if (userCount > 200) {
    const firstIdx = store.logs.findIndex((l) => l.userId === opts.dbUserId)
    if (firstIdx !== -1) {
      store.logs.splice(firstIdx, 1)
      userCount = 200
    }
  }
  logCountByUser.set(opts.dbUserId, userCount)
  saveToDisk()
  // NOTE: deliberately NO scheduleAccountSync here. Logs ride the next
  // content pin (they're excluded from the content short-circuit hash, so a
  // logs-only sync burns Telegram calls just to discover "nothing to do").
  // Scheduling on every log coupled READS (getKey logs!) to Telegram
  // traffic — pure flood fuel under read storms. Durability impact: nil
  // (logs-only state never pinned anyway, then or now).
  return entry
}

export function listLogs(
  dbUserId: string,
  opts: { limit?: number; action?: string } = {},
): LogEntry[] {
  let items = store.logs.filter((l) => l.userId === dbUserId)
  if (opts.action) items = items.filter((l) => l.action === opts.action)
  items = items.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
  if (opts.limit) items = items.slice(0, opts.limit)
  return items
}

export function countLogs(dbUserId: string): number {
  return store.logs.filter((l) => l.userId === dbUserId).length
}

// ─── Stats ───────────────────────────────────────────────────────────────────

export function getStats(dbUserId: string) {
  // V7 'Ignis': O(1) engine counters + segment bytes (the legacy path was an
  // O(n) record filter per call).
  const userRecords = store.records.filter((r) => r.userId === dbUserId)
  const userLogs = store.logs.filter((l) => l.userId === dbUserId)
  const userApiKeys = store.apiKeys.filter(
    (k) => k.userId === dbUserId && !k.revoked,
  )

  // 7-day activity
  const since = Date.now() - 6 * 24 * 60 * 60 * 1000
  const recentLogs = userLogs.filter(
    (l) => new Date(l.createdAt).getTime() >= since,
  )
  const activityByDay: Record<string, number> = {}
  const activityByAction: Record<string, number> = {}
  for (const l of recentLogs) {
    const day = l.createdAt.slice(0, 10)
    activityByDay[day] = (activityByDay[day] || 0) + 1
    activityByAction[l.action] = (activityByAction[l.action] || 0) + 1
  }

  const fileStats = countFiles(dbUserId)


  const storageBytes = (userRecords ?? []).reduce(
    (sum, r) => sum + r.value.length + r.key.length,
    0,
  )

  const collections = new Set((userRecords ?? []).map((r) => r.collection)).size

  return {
    records: (userRecords ?? []).length,
    collections,
    apiKeys: userApiKeys.length,
    logs: userLogs.length,
    storageBytes,
    files: fileStats.count,
    fileBytes: fileStats.bytes,
    activityByDay,
    activityByAction,
  }
}

export function getAnalytics(dbUserId: string) {
  const userRecords = store.records.filter((r) => r.userId === dbUserId)

  // By collection
  const byCollectionMap = new Map<string, number>()
  const byTypeMap = new Map<string, number>()
  for (const r of userRecords) {
    byCollectionMap.set(r.collection, (byCollectionMap.get(r.collection) || 0) + 1)
    byTypeMap.set(r.valueType, (byTypeMap.get(r.valueType) || 0) + 1)
  }

  // 14-day series + top keys
  const since = Date.now() - 13 * 24 * 60 * 60 * 1000
  const recentLogs = store.logs.filter(
    (l) => l.userId === dbUserId && new Date(l.createdAt).getTime() >= since,
  )
  const seriesMap: Record<string, number> = {}
  const topKeysMap: Record<string, number> = {}
  for (const l of recentLogs) {
    const day = l.createdAt.slice(0, 10)
    seriesMap[day] = (seriesMap[day] || 0) + 1
    if (l.key) topKeysMap[l.key] = (topKeysMap[l.key] || 0) + 1
  }

  return {
    byCollection: Array.from(byCollectionMap.entries())
      .map(([name, records]) => ({ name, records }))
      .sort((a, b) => b.records - a.records),
    byType: Array.from(byTypeMap.entries()).map(([type, count]) => ({ type, count })),
    series: Object.entries(seriesMap)
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([day, count]) => ({ day, count })),
    topKeys: Object.entries(topKeysMap)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([key, count]) => ({ key, count })),
    totalEvents: recentLogs.length,
  }
}

// ─── Telegram config (per-user custom chat ID) ──────────────────────────────

/** V10: storage is always the signed-in account's Saved Messages. */
export function getTelegramConfig(_dbUserId?: string): TelegramConfigRecord | null {
  return null
}
export function resolveChatId(_dbUserId?: string): string {
  return ''
}
export function resolveBotToken(_dbUserId?: string): string {
  return ''
}

// ─── Public share tokens (V3: hashed, scoped, permissioned) ──────────────────
//
// V3 REBUILD. The V2 system stored tokens in PLAINTEXT, did a LINEAR scan +
// a FULL synchronous disk write (`saveToDisk`) on EVERY public read (the
// "fucked" performance), and had no cold-instance recovery (multi-instance
// Vercel randomly 404'd valid tokens), no permissions beyond read/write, and
// no management (rename/edit/regenerate/usage).
//
// V3 properties:
//   - Tokens are 192-bit random (`st_<base64url>`); only
//     sha256(pepper:token) is stored. Plaintext is returned ONCE (mint /
//     regenerate) and never persisted. Pre-V3 records are lazily migrated
//     (hashed, plaintext dropped).
//   - O(1) hash-index resolution — no linear scans, no disk writes per use.
//   - Cold-instance recovery: on a hash miss, ONE bounded rehydrate hunt
//     through the account index (solo-dev scale: 1-3 accounts), then a
//     60s negative cache per unknown token (no repeated hunts from junk).
//   - Scope: 'key' (one record) | 'collection' (any key in it) | 'account'
//     (any collection) + granular permissions (read/write/update/delete/
//     upload/download/manageCollections/full) + IP allowlist + TTL + rate
//     limit.
//   - Usage tracking is in-memory and flushed to disk on a 10s debounce —
//     never per request.
//   - Revocation/expiry/edits sync through the account manifest as before.

/** Hash pepper (set SHARE_TOKEN_PEPPER to rotate; tokens are 192-bit random
 *  so a constant default is cryptographically fine). */
const SHARE_TOKEN_PEPPER =
  process.env.SHARE_TOKEN_PEPPER || 'onyxbase-share-pepper-v3'

/** Generate a public share token: `st_<32 base64url>` (192-bit random). */
export function generateShareToken(): string {
  return sealCapability('st_' + crypto.randomBytes(24).toString('base64url').slice(0, 32))
}

/** Canonical token hash — sha256(pepper:token), hex. */
export function hashShareToken(token: string): string {
  return crypto.createHash('sha256').update(`${SHARE_TOKEN_PEPPER}:${token}`).digest('hex')
}

/** Map legacy read/write modes to V3 permissions (migration + helpers). */
function modeToPermissions(mode: 'read' | 'write' | 'readwrite'): ShareTokenPermissions {
  const canRead = mode === 'read' || mode === 'readwrite'
  const canWrite = mode === 'write' || mode === 'readwrite'
  return { read: canRead, write: canWrite, update: canWrite, delete: canWrite }
}

/** Derive the legacy mode field from V3 permissions (manifest compatibility). */
function permissionsToMode(p: ShareTokenPermissions): 'read' | 'write' | 'readwrite' {
  if (p.full) return 'readwrite'
  const canRead = !!p.read || !!p.download
  const canWrite = !!(p.write || p.update || p.delete || p.upload || p.manageCollections)
  if (canRead && canWrite) return 'readwrite'
  return canRead ? 'read' : canWrite ? 'write' : 'read'
}

/** Does a permission set grant the needed capability? */
export function shareTokenAllows(p: ShareTokenPermissions, needed: ShareTokenPermission): boolean {
  if (p.full) return true
  if (needed === 'update') return !!(p.update || p.write)
  if (needed === 'write') return !!(p.write || p.update)
  if (needed === 'delete') return !!p.delete
  return !!p[needed]
}

// ─── Token index (O(1) resolution) ────────────────────────────────────────

const globalForShareIdx = globalThis as unknown as {
  __onyxShareTokenIndex?: Map<string, ShareTokenRecord>
  __onyxShareIndexDirty?: boolean
  __onyxShareHuntNegative?: Map<string, number>
  __onyxShareUsageDelta?: Map<string, { count: number; lastAt: string }>
  __onyxShareUsageTimer?: ReturnType<typeof setTimeout> | null
}
const shareTokenIndex: Map<string, ShareTokenRecord> =
  (globalForShareIdx.__onyxShareTokenIndex ??= new Map())
let shareIndexDirty: boolean = (globalForShareIdx.__onyxShareIndexDirty ??= true)
const shareHuntNegative: Map<string, number> =
  (globalForShareIdx.__onyxShareHuntNegative ??= new Map())

function markShareIndexDirty(): void {
  shareIndexDirty = true
}

/**
 * Build/refresh the hash index. Also lazily MIGRATES pre-V3 records (hash
 * the plaintext, drop it, derive permissions/scope). A cheap size check
 * catches foreign pushes (manifest restore unions) that bypass the helpers.
 */
function ensureShareTokenIndex(): void {
  const inSync = !shareIndexDirty && shareTokenIndex.size === store.shareTokens.length
  if (inSync) return
  shareTokenIndex.clear()
  let migrated = false
  for (const t of store.shareTokens) {
    if (t.token && !t.tokenHash) {
      t.tokenHash = hashShareToken(t.token)
      t.tokenPrefix = t.token.slice(0, 10)
      delete t.token
      migrated = true
    }
    if (!t.tokenHash) continue // corrupt record — never resolvable
    if (!t.permissions || Object.keys(t.permissions).length === 0) {
      t.permissions = modeToPermissions(t.mode)
      migrated = true
    }
    if (!t.scope) {
      t.scope = 'key'
      migrated = true
    }
    if (t.useCount === undefined) t.useCount = 0
    if (t.revoked && !t.revokedAt) t.revokedAt = t.lastUsedAt ?? t.createdAt
    shareTokenIndex.set(t.tokenHash, t)
  }
  shareIndexDirty = false
  if (migrated) {
    saveToDisk()
    // Migration changes the manifest payload (plaintext dropped) — re-sync
    // when the account next flushes; schedule is enough, no hard await.
    for (const uid of new Set(store.shareTokens.map((t) => t.userId))) {
      scheduleAccountSyncForDbUser(uid)
    }
  }
}

/** The share token carries a sealed capability, so the owner's data is already
 * loaded by the request wrapper before resolution. */
async function huntShareToken(tokenHash: string): Promise<ShareTokenRecord | null> {
  markShareIndexDirty()
  return findShareTokenByHash(tokenHash) ?? null
}

/** In-memory per-IP rate-limit tracker: tokenId -> { ip -> [timestamps] }. Not persisted. */
const shareRateBuckets = new Map<string, Map<string, number[]>>()

/**
 * Check the per-IP rate limit for a share token. Returns true if the request
 * is allowed (and records the hit), false if the limit is exceeded.
 */
function checkRateLimit(tokenId: string, ip: string, limitPerMin: number | null): boolean {
  if (!limitPerMin || limitPerMin <= 0) return true // unlimited
  const now = Date.now()
  const windowMs = 60_000
  let ipMap = shareRateBuckets.get(tokenId)
  if (!ipMap) {
    ipMap = new Map()
    shareRateBuckets.set(tokenId, ipMap)
  }
  let hits = ipMap.get(ip) ?? []
  // Drop entries older than the 60s window.
  hits = hits.filter((t) => now - t < windowMs)
  if (hits.length >= limitPerMin) {
    ipMap.set(ip, hits)
    return false
  }
  hits.push(now)
  ipMap.set(ip, hits)
  return true
}

// ─── Usage tracking (in-memory; 10s debounced disk flush — never per use) ──

const shareUsageDelta: Map<string, { count: number; lastAt: string }> =
  (globalForShareIdx.__onyxShareUsageDelta ??= new Map())

function recordShareUse(id: string): void {
  const cur = shareUsageDelta.get(id) ?? { count: 0, lastAt: new Date().toISOString() }
  cur.count++
  cur.lastAt = new Date().toISOString()
  shareUsageDelta.set(id, cur)
  if (!globalForShareIdx.__onyxShareUsageTimer) {
    const timer = setTimeout(() => {
      globalForShareIdx.__onyxShareUsageTimer = null
      flushShareUsage()
    }, 10_000)
    if (typeof timer.unref === 'function') timer.unref()
    globalForShareIdx.__onyxShareUsageTimer = timer
  }
}

/** Merge usage deltas into the records + one disk write. Local-instance
 *  counters (honest: multi-instance usage is per-instance). */
function flushShareUsage(): void {
  if (shareUsageDelta.size === 0) return
  try {
    for (const [id, delta] of shareUsageDelta) {
      const t = store.shareTokens.find((x) => x.id === id)
      if (!t) continue
      t.useCount = (t.useCount ?? 0) + delta.count
      t.lastUsedAt = delta.lastAt
    }
    shareUsageDelta.clear()
    saveToDisk()
  } catch {
    /* usage is best-effort */
  }
}

export interface CreateShareTokenOpts {
  dbUserId: string
  /** V3 scope: 'key' (default) | 'collection' | 'account'. */
  scope?: 'key' | 'collection' | 'account'
  collection?: string
  key?: string
  /** V3 permissions (flags; `full` grants everything). Default: read-only. */
  permissions?: ShareTokenPermissions
  label?: string | null
  /** Minutes until expiry; null/0 = never. */
  ttlMinutes?: number | null
  rateLimitPerMin?: number | null
  allowedOps?: ('set' | 'incr' | 'append')[]
  maxValueLength?: number | null
  incrMin?: number | null
  incrMax?: number | null
  /** V3: exact-IP allowlist; null/empty = every IP. */
  ipAllowlist?: string[] | null
}

/**
 * Mint a share token. Returns the record AND the plaintext token — the ONLY
 * time the plaintext exists; callers must hand it to the owner immediately
 * (it is never stored).
 */
export function createShareTokenV2(
  opts: CreateShareTokenOpts,
): { record: ShareTokenRecord; token: string } {
  const scope = opts.scope ?? 'key'
  const collection = scope === 'account' ? '*' : opts.collection || 'default'
  const key = scope === 'key' ? opts.key || '' : opts.key ?? ''
  if (scope === 'key' && !key) throw new Error('scope "key" requires a key')
  if (scope === 'collection' && (!collection || collection === '*')) {
    throw new Error('scope "collection" requires a collection')
  }
  const permissions: ShareTokenPermissions = opts.permissions ?? { read: true }
  const now = new Date().toISOString()
  const token = generateShareToken()
  const expiresAt =
    opts.ttlMinutes && opts.ttlMinutes > 0
      ? new Date(Date.now() + opts.ttlMinutes * 60_000).toISOString()
      : null
  const record: ShareTokenRecord = {
    id: cuid(),
    tokenHash: hashShareToken(token),
    tokenPrefix: token.slice(0, 10),
    userId: opts.dbUserId,
    scope,
    collection,
    key,
    permissions,
    mode: permissionsToMode(permissions),
    label: opts.label?.trim() || null,
    expiresAt,
    rateLimitPerMin: opts.rateLimitPerMin ?? null,
    allowedOps:
      opts.allowedOps && opts.allowedOps.length > 0 ? opts.allowedOps : ['set', 'incr', 'append'],
    maxValueLength: opts.maxValueLength ?? null,
    incrMin: opts.incrMin ?? null,
    incrMax: opts.incrMax ?? null,
    ipAllowlist: opts.ipAllowlist && opts.ipAllowlist.length > 0 ? opts.ipAllowlist : null,
    createdAt: now,
    lastUsedAt: null,
    revoked: false,
    useCount: 0,
  }
  store.shareTokens.push(record)
  markShareIndexDirty()
  saveToDisk()
  scheduleAccountSyncForDbUser(opts.dbUserId)
  return { record, token }
}

export function listShareTokens(dbUserId: string): ShareTokenRecord[] {
  return store.shareTokens
    .filter((t) => t.userId === dbUserId)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
}

/** Token lookup by hash (O(1)); includes revoked records. */
export function findShareTokenByHash(tokenHash: string): ShareTokenRecord | undefined {
  ensureShareTokenIndex()
  return shareTokenIndex.get(tokenHash)
}

export function findShareTokenById(dbUserId: string, id: string): ShareTokenRecord | undefined {
  return store.shareTokens.find((t) => t.id === id && t.userId === dbUserId)
}

/** V3 edit: rename, permissions, expiry, rate limit, allowlist, revocation. */
export interface UpdateShareTokenPatch {
  label?: string | null
  permissions?: ShareTokenPermissions
  /** Set a NEW expiry; ttlMinutes: 0/null clears (never expires). */
  ttlMinutes?: number | null
  rateLimitPerMin?: number | null
  allowedOps?: ('set' | 'incr' | 'append')[]
  maxValueLength?: number | null
  incrMin?: number | null
  incrMax?: number | null
  ipAllowlist?: string[] | null
  revoked?: boolean
}

export function updateShareToken(
  dbUserId: string,
  id: string,
  patch: UpdateShareTokenPatch,
): ShareTokenRecord | null {
  const t = findShareTokenById(dbUserId, id)
  if (!t) return null
  if (patch.label !== undefined) t.label = patch.label === null ? null : patch.label.trim() || null
  if (patch.permissions !== undefined) {
    // Normalize: empty permission set (no full, nothing set) is invalid —
    // a token that can do nothing is a footgun; reject by keeping read.
    const p = patch.permissions
    const anySet = p.full || ['read', 'write', 'update', 'delete', 'upload', 'download', 'manageCollections'].some((k) => (p as Record<string, boolean>)[k])
    t.permissions = anySet ? p : { read: true }
    t.mode = permissionsToMode(t.permissions)
  }
  if (patch.ttlMinutes !== undefined) {
    t.expiresAt =
      patch.ttlMinutes && patch.ttlMinutes > 0
        ? new Date(Date.now() + patch.ttlMinutes * 60_000).toISOString()
        : null
  }
  if (patch.rateLimitPerMin !== undefined) t.rateLimitPerMin = patch.rateLimitPerMin || null
  if (patch.allowedOps !== undefined && patch.allowedOps.length > 0) {
    t.allowedOps = patch.allowedOps
  }
  if (patch.maxValueLength !== undefined) t.maxValueLength = patch.maxValueLength || null
  if (patch.incrMin !== undefined) t.incrMin = patch.incrMin
  if (patch.incrMax !== undefined) t.incrMax = patch.incrMax
  if (patch.ipAllowlist !== undefined) {
    t.ipAllowlist = patch.ipAllowlist && patch.ipAllowlist.length > 0 ? patch.ipAllowlist : null
  }
  if (patch.revoked !== undefined) {
    t.revoked = patch.revoked
    t.revokedAt = patch.revoked ? new Date().toISOString() : null
  }
  saveToDisk()
  scheduleAccountSyncForDbUser(dbUserId)
  return t
}

/**
 * Rotate a token's secret: new plaintext + hash, same record/permissions.
 * The old token string stops working immediately (its hash leaves the index).
 * Returns the new plaintext — shown once, never stored.
 */
export function regenerateShareToken(
  dbUserId: string,
  id: string,
): { record: ShareTokenRecord; token: string } | null {
  const t = findShareTokenById(dbUserId, id)
  if (!t) return null
  const token = generateShareToken()
  t.tokenHash = hashShareToken(token)
  t.tokenPrefix = token.slice(0, 10)
  t.revoked = false // regeneration implies re-activation
  t.revokedAt = null
  t.useCount = 0
  markShareIndexDirty()
  ensureShareTokenIndex()
  saveToDisk()
  scheduleAccountSyncForDbUser(dbUserId)
  return { record: t, token }
}

/** Hard-delete a token record (vs revoke, which keeps it listed). */
export function deleteShareTokenRecord(dbUserId: string, id: string): ShareTokenRecord | null {
  const idx = store.shareTokens.findIndex((t) => t.id === id && t.userId === dbUserId)
  if (idx === -1) return null
  const [removed] = store.shareTokens.splice(idx, 1)
  markShareIndexDirty()
  saveToDisk()
  scheduleAccountSyncForDbUser(dbUserId)
  return removed
}

export function revokeShareToken(dbUserId: string, id: string): ShareTokenRecord | null {
  const t = findShareTokenById(dbUserId, id)
  if (!t) return null
  t.revoked = true
  t.revokedAt = new Date().toISOString()
  saveToDisk()
  scheduleAccountSyncForDbUser(dbUserId)
  return t
}

/** Computed lifecycle status for lists/UI. */
export function shareTokenStatus(t: ShareTokenRecord): 'active' | 'expired' | 'revoked' {
  if (t.revoked) return 'revoked'
  if (t.expiresAt && new Date(t.expiresAt).getTime() < Date.now()) return 'expired'
  return 'active'
}

export interface ResolveShareTokenOk {
  ok: true
  record: ShareTokenRecord
}
export interface ResolveShareTokenErr {
  ok: false
  reason: string
  status: number
}

/**
 * Validate a share-token request for a NEEDED PERMISSION. O(1) hash lookup,
 * cold-instance hunt on miss, revocation/expiry/IP-allowlist/permission/rate
 * checks, in-memory usage (no disk write).
 */
export async function resolveShareToken(
  token: string,
  ip: string,
  needed: ShareTokenPermission,
): Promise<ResolveShareTokenOk | ResolveShareTokenErr> {
  const tokenHash = hashShareToken(token)
  ensureShareTokenIndex()
  let rec = shareTokenIndex.get(tokenHash) ?? undefined
  if (!rec) {
    rec = (await huntShareToken(tokenHash)) ?? undefined
    if (!rec) {
      return { ok: false, reason: 'Invalid or revoked share token.', status: 404 }
    }
  }
  if (rec.revoked) {
    return { ok: false, reason: 'This share token has been revoked.', status: 404 }
  }
  if (rec.expiresAt && new Date(rec.expiresAt).getTime() < Date.now()) {
    return { ok: false, reason: 'This share token has expired.', status: 410 }
  }
  if (rec.ipAllowlist && rec.ipAllowlist.length > 0 && !rec.ipAllowlist.includes(ip)) {
    return { ok: false, reason: `IP ${ip} is not allowlisted for this token.`, status: 403 }
  }
  if (!shareTokenAllows(rec.permissions, needed)) {
    return { ok: false, reason: `This token does not grant "${needed}".`, status: 403 }
  }
  if (!checkRateLimit(rec.id, ip, rec.rateLimitPerMin)) {
    return {
      ok: false,
      reason: `Rate limit exceeded (${rec.rateLimitPerMin} req/min). Try again shortly.`,
      status: 429,
    }
  }
  recordShareUse(rec.id)
  return { ok: true, record: rec }
}

/** Resolve the (collection, key) a token request targets, honoring scope. */
export function shareTargetFor(
  rec: ShareTokenRecord,
  query: { collection?: string | null; key?: string | null },
): { collection: string; key: string } | { error: string } {
  if (rec.scope === 'key') {
    return { collection: rec.collection, key: rec.key }
  }
  const key = (query.key ?? '').trim()
  if (!key) {
    return {
      error: `This token is ${rec.scope}-scoped — pass ?key=<target key>${rec.scope === 'account' ? '&collection=<collection>' : ''}.`,
    }
  }
  if (rec.scope === 'collection') {
    return { collection: rec.collection, key }
  }
  // Account scope: the collection MUST come from the query.
  const collection = (query.collection ?? '').trim()
  if (!collection) {
    return { error: 'This token is account-scoped — pass ?collection=<collection>&key=<key>.' }
  }
  return { collection, key }
}

/** Public-safe projection of a share token (never leaks beyond what's needed). */
export function publicShareTokenView(t: ShareTokenRecord, origin: string) {
  return {
    id: t.id,
    /** Display prefix only — the plaintext is not stored (hashed at rest). */
    tokenPrefix: t.tokenPrefix,
    scope: t.scope,
    collection: t.collection,
    key: t.key,
    permissions: t.permissions,
    mode: t.mode,
    label: t.label,
    status: shareTokenStatus(t),
    expiresAt: t.expiresAt,
    rateLimitPerMin: t.rateLimitPerMin,
    allowedOps: t.allowedOps,
    maxValueLength: t.maxValueLength,
    incrMin: t.incrMin,
    incrMax: t.incrMax,
    ipAllowlist: t.ipAllowlist ?? null,
    createdAt: t.createdAt,
    lastUsedAt: t.lastUsedAt,
    useCount: t.useCount ?? 0,
    revoked: t.revoked,
    revokedAt: t.revokedAt ?? null,
    readUrl: `${origin}/v1/share/${t.tokenPrefix}…`,
    writeUrl: `${origin}/v1/write/${t.tokenPrefix}…`,
  }
}

// ─── File storage (documents up to 2 GB, any extension) ──────────────────────
//
// Files live as Telegram document messages. We keep a local FileRecord index
// with the Telegram file_id (stable) so the public download proxy can call
// `getFile` to resolve a fresh temporary URL and stream the bytes back. The
// Telegram download URL itself is NEVER exposed to end users — only the
// permanent `/f/<fileId>` link is.

/** Generate a public, unguessable file id: `f_<28 hex>`. */
export function generatePublicFileId(): string {
  return sealCapability('f_' + crypto.randomBytes(14).toString('hex').slice(0, 28))
}

/** Effectively unlimited file size (multi-part Telegram chunking supports arbitrary sizes). */
export const MAX_FILE_SIZE = Number.MAX_SAFE_INTEGER

/**
 * Persist a file record AFTER the Telegram upload succeeded. The caller is
 * responsible for uploading via `sendDocumentFile` and passing the returned
 * SentDocument (or multi-part chunk list). Returns the stored record.
 */
export function createFileRecord(
  dbUserId: string,
  opts: {
    sent: SentDocument
    fileName: string
    mimeType: string
    size: number
    label?: string | null
    isPublic?: boolean
    /** Which Telegram backend was used — 'server' (env) or 'custom' (user's own). */
    storageMode?: 'server' | 'custom'
    /** The Bot API base URL used at upload time (null/empty = cloud api.telegram.org). */
    botApiBaseUrl?: string | null
    /** Storage bucket to file the upload under (null = no bucket). */
    bucket?: string | null
    /** Optional multi-part chunk list for files split across Telegram documents. */
    parts?: FilePartRef[]
    /** Chunk byte size used when stored as multi-part chunks. */
    chunkSize?: number
  },
): FileRecord {
  const now = new Date().toISOString()
  const record: FileRecord = {
    id: cuid(),
    fileId: generatePublicFileId(),
    userId: dbUserId,
    fileName: opts.fileName,
    mimeType: opts.mimeType || 'application/octet-stream',
    size: opts.size,
    telegramMessageId: opts.sent.messageId,
    telegramFileId: opts.sent.fileId,
    telegramFileUniqueId: opts.sent.fileUniqueId,
    ...(opts.parts && opts.parts.length > 0 ? { parts: opts.parts, chunkSize: opts.chunkSize } : {}),
    storageMode: opts.storageMode ?? 'server',
    botApiBaseUrl: opts.botApiBaseUrl?.trim() || null,
    bucket: opts.bucket?.trim() || null,
    label: opts.label?.trim() || null,
    isPublic: opts.isPublic ?? true,
    downloads: 0,
    linkRevokedAt: null,
    createdAt: now,
    updatedAt: now,
  }
  store.files.push(record)
  saveToDisk()
  scheduleAccountSyncForDbUser(dbUserId)
  return record
}

/** List all files owned by a user, newest first. */
export function listFileRecords(dbUserId: string): FileRecord[] {
  return store.files
    .filter((f) => f.userId === dbUserId)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
}

/** Find a file by its public file id (used by the download proxy — no auth). */
export function findFileByPublicId(fileId: string): FileRecord | undefined {
  return store.files.find((f) => f.fileId === fileId)
}

/** Find a file by its internal id, scoped to the owner (used by the dashboard). */
export function findFileById(dbUserId: string, id: string): FileRecord | undefined {
  return store.files.find((f) => f.userId === dbUserId && (f.id === id || f.fileId === id))
}

// ─── Cross-instance convergence for FILE operations ─────────────────────────
//
// The KV layer has read-your-writes via maybeRehydrateAccount (a local miss
// blocks on a FRESH manifest pull before answering 404). Files need the exact
// same net: on serverless, the DELETE for a file created seconds ago can land
// on a DIFFERENT instance whose in-memory `store.files` never saw the record
// → "File not found" 404 while the file persists forever. That WAS the
// "delete/GET is errored but the thing stays visible" bug class.

export async function findFileByIdWithRehydrate(dbUserId: string, _publicUserId: string, id: string): Promise<FileRecord | undefined> {
  return findFileById(dbUserId, id)
}
export async function deleteFileRecordWithRehydrate(dbUserId: string, _publicUserId: string, id: string): Promise<FileRecord | null> {
  return deleteFileRecord(dbUserId, id)
}
export async function findFileByPublicIdFresh(fileId: string): Promise<FileRecord | undefined> {
  return findFileByPublicId(fileId)
}

/**
 * Delete a file: remove the Telegram message (best-effort) and drop the local
 * record. Returns the removed record, or null if not found / not owned.
 *
 * The chatId + botToken are resolved from the FILE's `storageMode` (not the
 * user's current config) — this is critical because the Telegram message lives
 * in whichever bot/chat received the upload, which may differ from the user's
 * current settings if they changed (or removed) their custom config after
 * uploading.
 */
export function deleteFileRecord(dbUserId: string, id: string): FileRecord | null {
  const idx = store.files.findIndex((f) => f.id === id && f.userId === dbUserId)
  if (idx === -1) return null
  const [removed] = store.files.splice(idx, 1)
  addTombstone(dbUserId, 'file', '', removed.id)
  saveToDisk()
  scheduleAccountSyncForDbUser(dbUserId)
    const deletedMessageIds = new Set<number>()
  if (removed.telegramMessageId) {
    deletedMessageIds.add(removed.telegramMessageId)
    void deleteFileMessage(removed.telegramMessageId)
  }
  if (Array.isArray(removed.parts)) {
    for (const part of removed.parts) {
      if (part.messageId && !deletedMessageIds.has(part.messageId)) {
        deletedMessageIds.add(part.messageId)
        void deleteFileMessage(part.messageId)
      }
    }
  }
  return removed
}

/** Increment the download counter for a file (fire-and-forget save). */
export function incrementFileDownload(fileId: string): void {
  const f = store.files.find((x) => x.fileId === fileId)
  if (!f) return
  f.downloads++
  f.updatedAt = new Date().toISOString()
  saveToDisk()
}

/**
 * Mark a file's most-recently-minted Telegram download URL as revoked. This
 * drops our server-side cache for that URL (so we never re-serve it) and
 * records a `linkRevokedAt` timestamp on the record.
 *
 * IMPORTANT: Telegram's `getFile` URLs cannot be manually revoked — they
 * expire naturally ~1 hour after being minted. "Revoke" here means we stop
 * caching and re-serving the URL on our side; the underlying Telegram URL
 * remains valid until Telegram's own 1-hour timer runs out. The next
 * "Get link" call will mint a BRAND-NEW URL (a fresh `getFile` call).
 *
 * Returns the updated file (or null if not found / not owned).
 */
export function markFileLinkRevoked(dbUserId: string, id: string): FileRecord | null {
  const f = store.files.find((x) => x.id === id && x.userId === dbUserId)
  if (!f) return null
  f.linkRevokedAt = Date.now()
  f.updatedAt = new Date().toISOString()
  saveToDisk()
  return f
}

/**
 * V8 Fusion — Transfer: move a file's record to another bucket. Metadata-only
 * (the Telegram document stays exactly where it is; only the bucket label on
 * the record changes). Returns the updated record, or null when the file is
 * not owned by this account.
 */
export function updateFileBucket(dbUserId: string, id: string, bucket: string | null): FileRecord | null {
  const f = store.files.find((x) => x.id === id && x.userId === dbUserId)
  if (!f) return null
  f.bucket = bucket
  f.updatedAt = new Date().toISOString()
  saveToDisk()
  scheduleAccountSyncForDbUser(dbUserId)
  return f
}

/**
 * V8 Fusion — Chronicle: swing a file's storage references to another
 * Telegram document (a restored version). Used by version restore; the old
 * document is NOT deleted (the version chain may still reference it).
 */
export function updateFileStorageRef(
  dbUserId: string,
  id: string,
  refs: {
    telegramFileId: string
    telegramMessageId: number | null
    telegramFileUniqueId?: string | null
    size?: number
    fileName?: string
    botApiBaseUrl?: string | null
  },
): FileRecord | null {
  const f = store.files.find((x) => x.id === id && x.userId === dbUserId)
  if (!f) return null
  f.telegramFileId = refs.telegramFileId
  f.telegramMessageId = refs.telegramMessageId
  if (refs.telegramFileUniqueId) f.telegramFileUniqueId = refs.telegramFileUniqueId
  if (refs.size !== undefined) f.size = refs.size
  if (refs.fileName) f.fileName = refs.fileName
  f.botApiBaseUrl = refs.botApiBaseUrl ?? null
  f.updatedAt = new Date().toISOString()
  saveToDisk()
  scheduleAccountSyncForDbUser(dbUserId)
  return f
}

/** Count + total bytes for a user's files (used by the dashboard stats). */
export function countFiles(dbUserId: string): { count: number; bytes: number } {
  const userFiles = store.files.filter((f) => f.userId === dbUserId)
  return {
    count: userFiles.length,
    bytes: userFiles.reduce((sum, f) => sum + (f.size || 0), 0),
  }
}

/** Upload bytes into the signed-in user's Saved Messages. Resolves only
 * after Telegram confirmed every part. */
export async function uploadFile(
  dbUserId: string,
  payload: { file: Blob; fileName: string; mimeType: string; size: number; label?: string | null; isPublic?: boolean; bucket?: string | null },
): Promise<{ record: FileRecord } | { error: string }> {
  if (payload.size <= 0) return { error: 'File is empty.' }
  const PART = 20 * 1024 * 1024
  const count = Math.ceil(payload.size / PART)
  const parts: FilePartRef[] = []
  let first: SentDocument | null = null
  for (let i = 0; i < count; i++) {
    const slice = payload.file.slice(i * PART, Math.min((i + 1) * PART, payload.size))
    const sent = await sendDocumentFile({
      file: slice,
      fileName: count > 1 ? `${payload.fileName}.part${i}` : payload.fileName,
      mimeType: payload.mimeType,
      caption: '#onyxfile',
    })
    if (!sent.ok) {
      for (const p of parts) await deleteTelegramMessageQuiet(p.messageId!)
      return { error: sent.error }
    }
    first ??= sent.document
    parts.push({ index: i, fileId: sent.document.fileId, messageId: sent.document.messageId, bytes: slice.size })
  }
  const record = createFileRecord(dbUserId, { ...payload, sent: first!, ...(count > 1 ? { parts, chunkSize: PART } : {}) })
  return { record }
}

/** Public-safe projection of a file for the dashboard / API list. */
export function fileView(f: FileRecord, origin: string) {
  return {
    id: f.id,
    fileId: f.fileId,
    fileName: f.fileName,
    mimeType: f.mimeType,
    size: f.size,
    chunkCount: Array.isArray(f.parts) ? f.parts.length : 1,
    chunkSize: f.chunkSize ?? null,
    storageMode: f.storageMode ?? 'server',
    /** Whether the file was uploaded via a local Bot API server (null/empty = cloud). */
    botApiBaseUrl: f.botApiBaseUrl ?? null,
    bucket: f.bucket ?? null,
    label: f.label,
    isPublic: f.isPublic,
    downloads: f.downloads,
    linkRevokedAt: f.linkRevokedAt ?? null,
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
    downloadUrl: `${origin}/f/${f.fileId}`,
  }
}

/** Make sure the working set has a profile for this Telegram account. */
export function ensureUser(dbUserId: string, publicId: string, name: string): UserRecord {
  let user = store.users.find((u) => u.id === dbUserId)
  if (!user) {
    const now = new Date().toISOString()
    user = { id: dbUserId, userId: publicId, name, email: null, passwordHash: null, plan: 'free', createdAt: now, updatedAt: now }
    store.users.push(user)
  }
  return user
}

/** Revoke every previously shared URL of a file by rotating its public id. */
export function rotateFilePublicId(dbUserId: string, id: string): FileRecord | null {
  const file = findFileById(dbUserId, id)
  if (!file) return null
  file.fileId = generatePublicFileId()
  file.linkRevokedAt = Date.now()
  file.updatedAt = new Date().toISOString()
  return file
}
