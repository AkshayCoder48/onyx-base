/**
 * Onyx Base — Telegram-only in-memory store with JSON cache.
 *
 * This replaces the previous Prisma/SQLite layer. Telegram is the durable
 * backup (every write is mirrored as a structured message). A flat JSON file
 * (`db/cloudkv.json`) is used as a local cache so the index survives process
 * restarts — it mirrors exactly what's in Telegram and contains no data that
 * isn't also in the channel.
 *
 * Data model (mirrors the old Prisma schema):
 *   - User       { id, userId, name, email, plan, createdAt, updatedAt }
 *   - ApiKey     { id, key, name, userId, createdAt, lastUsedAt, revoked }
 *   - Record     { id, userId, collection, key, value, valueType, telegramMessageId, createdAt, updatedAt }
 *   - Log        { id, userId, action, key, detail, source, ip, createdAt }
 *
 * Collections are derived (distinct collection names per user from records).
 */

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import {
  sendKvMessage,
  editKvMessage,
  deleteKvMessage,
  sendAndPinManifest,
  sendAndPinFullState,
  fetchPinnedManifest,
  sendDocumentFile,
  deleteFileMessage,
  CLOUD_UPLOAD_LIMIT_BYTES,
  LOCAL_BOT_API_LIMIT_BYTES,
  type TelegramPayload,
  type SentDocument,
  // V4 per-account manifest transport
  fetchAccountIndex,
  pinAccountIndex,
  sendAccountManifest,
  fetchAccountManifest,
  sendLargeValueDocument,
  manifestContentSha,
  notePacingThrottle,
  throttleYieldMs,
  isV6Entry,
  isV7Entry,
  isV8Entry,
  SYSTEM_ACCOUNT_ID,
  sendGzippedDocument,
  sendGzippedJsonDocument,
  downloadDocumentBytes,
  downloadJsonDocument,
  deleteTelegramMessage,
  deleteTelegramMessageQuiet,
  V7_SEGMENT_MARKER,
  type AccountIndex,
  type AccountIndexEntry,
  type AccountEntry,
  type AccountEntryV7,
  type AccountEntryV8,
  type AccountManifest,
} from '@/lib/telegram'
import { hashPassword, verifyPassword } from '@/lib/password'
import {
  registerLegacyV6StoreAdapter,
  noteLegacyV6RecordSet,
  noteLegacyV6RecordDelete,
  syncLegacyV6Account,
  rehydrateLegacyV6Account,
} from '@/lib/v7/legacy-chat'
import {
  registerV7StoreAdapter,
  syncIgnisAccount,
  rehydrateIgnisAccount,
  v7ChatStats,
} from '@/lib/v7/chat'
import { LsmEngine, type LsmSegmentIo } from '@/lib/lsm/engine'
import {
  registerV8StoreAdapter,
  syncV8Account,
  rehydrateV8Account,
  v8SyncStats,
} from '@/lib/v8/sync'
import { V8FusionEngine, type V8DocIo } from '@/lib/v8/engine'
import { perfCount } from '@/lib/perf'
import {
  msOf,
  maxIso,
  asArray,
  tombMap,
  mergeTombstoneLists,
  mergeAccountManifests,
} from '@/lib/v7/legacy-merge'

export { mergeAccountManifests }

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
  adminKeys: AdminKeyRecord[]
  /** Delete tombstones — see RecordTombstone. Persisted + synced. */
  recordTombstones: RecordTombstone[]
}

export interface CollectionNameRecord {
  userId: string
  name: string
  createdAt: string
}

// ─── Admin keys ──────────────────────────────────────────────────────────────

/**
 * Admin keys grant cross-user read access to ALL data in the system — every
 * user's collections, records, files, and API keys. They are used by the
 * `/admin` dashboard, which is a separate app surface only reachable with an
 * `onyxbase_*` key.
 *
 * The bootstrap key (the value of `process.env.BOOTSTRAP_ADMIN_KEY`, set by
 * the operator in `.env`) cannot be revoked.
 * Additional admins are created by "promoting" a regular user (via their
 * `kv_live_*` key) — this mints a new `onyxbase_<hex>` key for them.
 *
 * Admin keys ALSO work as a regular Bearer token on /v1/* and /api/* routes —
 * they map to a virtual admin user (id `admin`, userId `usr_admin`) so the
 * admin can use the basic storage app too.
 */
export interface AdminKeyRecord {
  id: string
  /** The full key string, e.g. `onyxbase_<hex>` (the bootstrap value comes from BOOTSTRAP_ADMIN_KEY env). */
  key: string
  /** Human-readable label (e.g. "Bootstrap Admin", "Promoted from alice@…"). */
  label: string
  createdAt: string
  /** Who created this key: `'bootstrap'` or the id of the promoting admin key. */
  createdBy: string
  /** The dbUserId this admin was promoted from (null for bootstrap). */
  promotedFromUserId: string | null
  /** The email of the user this admin was promoted from (for display). */
  promotedFromUserEmail: string | null
  revoked: boolean
}

/**
 * The bootstrap admin key — always works, cannot be revoked.
 *
 * SECURITY: Loaded from `process.env.BOOTSTRAP_ADMIN_KEY` so the production key
 * is NEVER committed to source control. Operators set it in `.env` (which is
 * gitignored). The legacy hard-coded value is gone — if the env var is missing
 * we surface that loudly at boot instead of silently using a leaked default.
 */
export const BOOTSTRAP_ADMIN_KEY = process.env.BOOTSTRAP_ADMIN_KEY || ''

/** True when an operator has configured the bootstrap admin key. */
export const BOOTSTRAP_ADMIN_KEY_CONFIGURED = BOOTSTRAP_ADMIN_KEY.length > 0

/** The virtual admin user's dbUserId (admin can use the regular app too). */
export const ADMIN_DB_USER_ID = 'admin'
export const ADMIN_PUBLIC_USER_ID = 'usr_admin'

// ─── Persistence ─────────────────────────────────────────────────────────────

// On serverless platforms (Vercel / Cloudflare Pages / Workers) the working
// directory is read-only, so the JSON cache must live in /tmp (the only
// writable, per-instance-ephemeral dir). Locally we keep it in ./db so the
// cache survives hot reloads. Telegram is always the durable layer; this file
// is only a fast local index.
const isServerlessRuntime =
  !!process.env.VERCEL || !!process.env.CF_PAGES || !!process.env.CLOUDFLARE
const DATA_DIR = isServerlessRuntime ? '/tmp' : path.join(process.cwd(), 'db')
const STORE_PATH = path.join(DATA_DIR, 'cloudkv.json')

const EMPTY_STORE: StoreShape = { users: [], apiKeys: [], records: [], logs: [], telegramConfigs: [], shareTokens: [], files: [], collectionNames: [], adminKeys: [], recordTombstones: [] }

function loadFromDisk(): StoreShape {
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf-8')
    const parsed = JSON.parse(raw) as StoreShape
    return {
      users: parsed.users ?? [],
      apiKeys: parsed.apiKeys ?? [],
      records: parsed.records ?? [],
      logs: parsed.logs ?? [],
      telegramConfigs: parsed.telegramConfigs ?? [],
      shareTokens: parsed.shareTokens ?? [],
      files: parsed.files ?? [],
      collectionNames: parsed.collectionNames ?? [],
      adminKeys: parsed.adminKeys ?? [],
      recordTombstones: parsed.recordTombstones ?? [],
    }
  } catch {
    return { ...EMPTY_STORE }
  }
}

/**
 * Coalesced disk-cache writer. The old saveToDisk wrote the FULL store JSON
 * synchronously on EVERY mutation — O(n²) on a bulk import (100k records ×
 * a 25MB stringify each = minutes of pure serialization). Now mutations
 * only mark dirty; ONE trailing write lands within 200ms of the last
 * mutation. Telegram is the durable layer — this file is a best-effort
 * local cache, so a coalescing window costs nothing in durability terms.
 *
 * RECORDS CAP: once the store holds more than DISK_CACHE_MAX_RECORDS, the
 * cache stops snapshotting record bodies entirely (a 100k-record store
 * would otherwise pay a 25MB stringify + write on every mutation batch —
 * ~0.5s of event-loop blocking per request under load). Identity data
 * (users, keys, config) still caches; records rehydrate from Telegram
 * on demand (maybeRehydrateAccount / auth-on-miss) — correct by design.
 */
let diskCacheDirty = false
let diskCacheTimer: ReturnType<typeof setTimeout> | null = null
const DISK_CACHE_COALESCE_MS = 200
const DISK_CACHE_MAX_RECORDS = 10_000

function writeDiskCacheNow(): void {
  diskCacheDirty = false
  if (diskCacheTimer) {
    clearTimeout(diskCacheTimer)
    diskCacheTimer = null
  }
  try {
    const dir = path.dirname(STORE_PATH)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    const data: StoreShape & { recordsTruncated?: boolean } = {
      users: store.users,
      apiKeys: store.apiKeys,
      records: store.records.length > DISK_CACHE_MAX_RECORDS ? [] : store.records,
      logs: store.logs,
      telegramConfigs: store.telegramConfigs,
      shareTokens: store.shareTokens,
      files: store.files,
      collectionNames: store.collectionNames,
      adminKeys: store.adminKeys,
      recordTombstones: store.recordTombstones,
      recordsTruncated: store.records.length > DISK_CACHE_MAX_RECORDS,
    }
    // Atomic write: write to a temp file in the same directory, then rename.
    // `rename` is atomic on POSIX, so a crash mid-write can never leave a
    // truncated/corrupt cloudkv.json — at worst the old version stays.
    const tmpPath = STORE_PATH + '.tmp'
    fs.writeFileSync(tmpPath, JSON.stringify(data), 'utf-8')
    fs.renameSync(tmpPath, STORE_PATH)
  } catch (err) {
    console.error('[store] failed to write JSON cache:', err)
  }
}

/** Mark the disk cache dirty; ONE trailing write lands shortly after the
 * last mutation (see writeDiskCacheNow for why this is coalesced). */
function saveToDisk() {
  diskCacheDirty = true
  if (diskCacheTimer) return // timer armed → the freeze guard for this cycle is already registered
  diskCacheTimer = setTimeout(() => {
    diskCacheTimer = null
    if (diskCacheDirty) writeDiskCacheNow()
  }, DISK_CACHE_COALESCE_MS)
  // Serverless freeze guard: if the instance is frozen before the trailing
  // write fires, flush it in the after() window first. Registered ONCE per
  // write cycle (not per mutation — a 100k-record import must not stack
  // 100k after() hooks).
  keepAliveUntilSyncFlushed(async () => {
    if (diskCacheDirty) writeDiskCacheNow()
    return
  })
}

/** Flush any pending coalesced disk-cache write immediately. */
export function flushDiskCacheNow(): void {
  if (diskCacheDirty || diskCacheTimer) writeDiskCacheNow()
}

// ─── In-memory store (survives hot reloads via globalThis) ───────────────────

const globalForStore = globalThis as unknown as { __cloudkvStore?: StoreShape }

// Merge loaded data with the empty shape so newly-added fields (like
// telegramConfigs, passwordHash) are always present even if the cache file
// predates them. Legacy users (created before password support) get
// passwordHash coerced from undefined → null.
function ensureShape(loaded: Partial<StoreShape>): StoreShape {
  const users = (loaded.users ?? []).map((u) => ({
    ...u,
    passwordHash: u.passwordHash ?? null,
  }))
  return {
    users,
    // v3 migration: backfill scopes / expiresAt / allowlists / rate limits on
    // any key persisted before these fields existed. Missing scopes = [] which
    // means full access (backward compatible — old keys keep working unchanged).
    apiKeys: (loaded.apiKeys ?? []).map((k) => ({
      ...k,
      scopes: Array.isArray(k.scopes) ? k.scopes : [],
      expiresAt: k.expiresAt ?? null,
      collectionAllowList: Array.isArray(k.collectionAllowList) ? k.collectionAllowList : [],
      tableAllowList: Array.isArray(k.tableAllowList) ? k.tableAllowList : [],
      rateLimitPerMin: k.rateLimitPerMin ?? null,
      rateLimitMbPerDay: k.rateLimitMbPerDay ?? null,
    })),
    records: loaded.records ?? [],
    logs: loaded.logs ?? [],
    telegramConfigs: (loaded.telegramConfigs ?? []).map((c) => ({
      ...c,
      botApiBaseUrl: c.botApiBaseUrl ?? null,
    })),
    shareTokens: loaded.shareTokens ?? [],
    // Backfill `storageMode`, `linkRevokedAt`, and `botApiBaseUrl` on legacy
    // file records (created before these fields existed). Old files defaulted
    // to the env bot, so we treat them as 'server' — correct for any file
    // uploaded before the server-vs-custom split, since the only path was env
    // fallback.
    files: (loaded.files ?? []).map((f) => ({
      ...f,
      storageMode: (f.storageMode ?? 'server') as 'server' | 'custom',
      linkRevokedAt: f.linkRevokedAt ?? null,
      botApiBaseUrl: f.botApiBaseUrl ?? null,
      bucket: f.bucket ?? null,
    })),
    collectionNames: loaded.collectionNames ?? [],
    adminKeys: loaded.adminKeys ?? [],
    recordTombstones: loaded.recordTombstones ?? [],
  }
}

/**
 * Backfill any missing fields on an EXISTING store object IN PLACE — and
 * return the SAME reference.
 *
 * This is critical: in dev mode Turbopack can re-evaluate this module, which
 * would normally call `ensureShape(globalStore)` and return a NEW object. If
 * that happened, route handlers that imported the module before the
 * re-evaluation would keep mutating the OLD store, while freshly-imported
 * handlers (e.g. `/f/[id]` after an edit) would read from the NEW (stale)
 * copy. The symptom: a file is uploaded (written to store-A + disk), the
 * `/v1/files` list sees it, but `/f/<id>` returns 404 because it searches
 * store-B. Mutating in place guarantees every module instance shares one
 * mutable store object.
 */
function backfillInPlace(existing: StoreShape): StoreShape {
  if (!Array.isArray(existing.users)) existing.users = []
  for (const u of existing.users) {
    if (u.passwordHash === undefined) u.passwordHash = null
  }
  if (!Array.isArray(existing.apiKeys)) existing.apiKeys = []
  if (!Array.isArray(existing.records)) existing.records = []
  if (!Array.isArray(existing.logs)) existing.logs = []
  if (!Array.isArray(existing.telegramConfigs)) existing.telegramConfigs = []
  for (const c of existing.telegramConfigs) {
    if (c.botApiBaseUrl === undefined) c.botApiBaseUrl = null
  }
  if (!Array.isArray(existing.shareTokens)) existing.shareTokens = []
  if (!Array.isArray(existing.files)) existing.files = []
  for (const f of existing.files) {
    if (f.storageMode === undefined) f.storageMode = 'server'
    if (f.linkRevokedAt === undefined) f.linkRevokedAt = null
    if (f.botApiBaseUrl === undefined) f.botApiBaseUrl = null
    if (f.bucket === undefined) f.bucket = null
  }
  if (!Array.isArray(existing.collectionNames)) existing.collectionNames = []
  if (!Array.isArray(existing.adminKeys)) existing.adminKeys = []
  if (!Array.isArray(existing.recordTombstones)) existing.recordTombstones = []
  return existing
}

const store: StoreShape = globalForStore.__cloudkvStore
  ? backfillInPlace(globalForStore.__cloudkvStore)
  : (globalForStore.__cloudkvStore = ensureShape(loadFromDisk()))

// Seed the bootstrap admin key if it's missing (idempotent — runs on every
// cold boot but only writes once).
seedBootstrapAdminKey()

// Seed any operator-configured external admin keys (kv_live_* keys listed in
// ADMIN_API_KEYS) so they grant admin privileges on the regular-key auth path.
// Also idempotent — only writes when a new key is added.
seedExternalAdminKeys()

// Cold-boot rehydration: if Telegram is configured (env bot token + chat id),
// pull the pinned manifest and restore everything (users, keys, records, logs,
// files, …) that's missing from the local cache.
//
// V4 flow: on cold boot we FIRST try to migrate V3→V4 (which is a no-op if a
// V4 index is already pinned). If migration runs, it restores the full state
// from the V3 document. If we're already in V4 mode, the per-account
// rehydrateAccountFromTelegram() calls (triggered by auth-on-miss) fetch each
// account's data on demand. The legacy rehydrateFromTelegram() is kept as a
// fallback for the case where no V4 index exists AND migration fails.
//
// On Vercel (serverless), every cold boot starts with an empty /tmp + empty
// in-memory store — so we ALWAYS rehydrate there. Locally, we only rehydrate
// when the cache is empty (to avoid hammering Telegram on every dev-server
// reload). Fire-and-forget — never blocks startup. The actual fetch happens
// on the next tick so module loading isn't delayed.
//
// NOTE: this is fire-and-forget. If a request comes in before rehydration
// completes, the auth layer's rehydrate-on-miss fallback (in authenticate())
// handles it — it awaits rehydrateFromTelegram()/rehydrateAccountFromTelegram()
// and retries the key lookup.
const isServerless = isServerlessRuntime
const localNeedsRehydrate = store.users.length === 0 || store.apiKeys.length === 0
// Eager cold-boot rehydrate runs LOCALLY ONLY. On serverless every deploy
// boots N cold instances at once — N simultaneous full rehydrates stampede
// Telegram into 429s, arming throttle windows that fail all writes for
// minutes (proven live: every deploy poisoned itself). On-demand recovery
// (auth-on-miss, refresh-first GET, fetch-merge sync) converges correctly
// without eager work, so serverless instances boot quiet and hydrate lazily.
if (!isServerless && localNeedsRehydrate) {
  setImmediate(() => {
    void (async () => {
      // 1. Try V4 migration first (no-op if already migrated). This restores
      //    the full state from the V3 document if it runs.
      try {
        const m = await migrateV3ToV4()
        if (m.migrated) {
          // Migration restored everything — done.
          return
        }
        if (m.accounts > 0) {
          // Already in V4 mode. Per-account rehydration happens on demand via
          // auth-on-miss. But to warm the admin panel, pull the __system__
          // account + every account listed in the index.
          try {
            await rehydrateAccountFromTelegram(SYSTEM_ACCOUNT_ID)
          } catch { /* best-effort */ }
          return
        }
      } catch (err) {
        console.error('[store] V3→V4 migration failed:', err)
      }
      // 2. Fallback: legacy V3 full-state rehydration.
      try {
        await rehydrateFromTelegram()
      } catch (err) {
        console.error('[store] cold-boot rehydrate failed:', err)
      }
    })()
  })
} else {
  // Local dev with a warm cache, AND all serverless boots: still detect V4
  // mode so the admin panel's Storage tab shows the correct status +
  // per-account manifests. This is a single cheap getChat call (no
  // rehydration, just sets v4Mode + caches the index). Fire-and-forget.
  setImmediate(() => {
    void getAccountIndex().catch(() => {
      /* best-effort — V3 mode remains active */
    })
  })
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
  return 'kv_live_' + crypto.randomBytes(28).toString('hex').slice(0, 28)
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
    passwordHash: opts.password ? hashPassword(opts.password) : null,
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
  void syncUserIdentityToTelegram(user.id)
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

/**
 * Verify an email + password pair and return the matching user.
 * Used by the email+password recovery login flow: when a user has lost their
 * API key, they can sign back in with the email + password they registered
 * with to retrieve a working key. Returns null on any mismatch.
 */
export function findUserByCredentials(
  email: string,
  password: string,
): UserRecord | null {
  const user = findUserByEmail(email)
  if (!user) return null
  if (!verifyPassword(password, user.passwordHash)) return null
  return user
}

/**
 * Email lookup with the same V4 index-scan slow path `authenticate()` uses
 * for API keys. `findUserByEmail` is memory-only, so a fresh serverless
 * instance (which never handled the register) can't see users created
 * elsewhere — email+password login 401s cross-instance for every new user.
 * On a local miss, scan the pinned account index and rehydrate each
 * account's manifest until the email is found (rehydrated users stay in
 * memory, so each instance pays the scan at most once per unknown email).
 */
export async function findUserByEmailWithRehydrate(email: string): Promise<UserRecord | undefined> {
  const fast = findUserByEmail(email)
  if (fast) return fast
  try {
    // FRESH (uncached) index: the scan already pays N manifest fetches, so
    // one getChat is nothing — and a cached index would miss accounts
    // created after this instance warmed (login 401 for new users).
    const idx = await fetchFreshIndex()
    if (!idx) return undefined
    for (const entry of Object.values(idx.accounts)) {
      await rehydrateAccountFromTelegram(entry.userId)
      const hit = findUserByEmail(email)
      if (hit) return hit
    }
  } catch {
    // Rehydrate failure surfaces as a plain miss — the caller reports its
    // generic auth error (same as a wrong email).
  }
  return undefined
}

/**
 * Credential check with cross-instance email discovery. Same contract as
 * `findUserByCredentials`, but a fresh instance can still verify users
 * registered elsewhere.
 */
export async function findUserByCredentialsWithRehydrate(
  email: string,
  password: string,
): Promise<UserRecord | null> {
  const fast = findUserByCredentials(email, password)
  if (fast) return fast
  const user = await findUserByEmailWithRehydrate(email)
  if (!user) return null
  if (!verifyPassword(password, user.passwordHash)) return null
  return user
}

/**
 * Set or update a user's password. Used by an authenticated "set password"
 * flow so legacy accounts (created without a password) can add one later.
 * Returns the updated user, or null if the user doesn't exist.
 */
export function setUserPassword(
  dbUserId: string,
  password: string,
): UserRecord | null {
  const user = store.users.find((u) => u.id === dbUserId)
  if (!user) return null
  user.passwordHash = hashPassword(password)
  user.updatedAt = new Date().toISOString()
  saveToDisk()
  // V4: re-sync this account's own manifest so the new password hash is
  // persisted to the Telegram public database.
  scheduleAccountSyncForDbUser(dbUserId)
  void syncUserIdentityToTelegram(user.id)
  return user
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
  void syncUserIdentityToTelegram(dbUserId)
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
  void syncUserIdentityToTelegram(dbUserId)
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
  void syncUserIdentityToTelegram(dbUserId)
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

// ─── Identity manifest (Telegram-backed recovery) ────────────────────────────
//
// Every identity mutation (createUser / createApiKey / revokeApiKey) mirrors
// the full identity state to the Telegram chat's PINNED message. Because
// `getChat` returns the pinned message text, we can read it back on cold boot
// or on an auth miss — making API keys survive full local-store resets.

interface IdentityManifest {
  cloudkv: true
  version: 3
  exportedAt: string
  users: UserRecord[]
  apiKeys: ApiKeyRecord[]
  /** v2+: full app state so serverless (Vercel) cold boots restore everything. */
  records?: RecordEntry[]
  logs?: LogEntry[]
  files?: FileRecord[]
  shareTokens?: ShareTokenRecord[]
  collectionNames?: CollectionNameRecord[]
  telegramConfigs?: TelegramConfigRecord[]
  adminKeys?: AdminKeyRecord[]
}

/**
 * Build the FULL-state manifest (every array in the store) as JSON.
 *
 * v3: ApiKeyRecord now carries scopes / expiresAt / collectionAllowList /
 * tableAllowList / rateLimitPerMin / rateLimitMbPerDay. Old v2 manifests
 * restore fine — missing fields are defaulted in restoreIdentityFromBackup.
 *
 * v2: the manifest now carries records, logs, files, shareTokens,
 * collectionNames, telegramConfigs, and adminKeys — not just users + apiKeys.
 * This is the durability layer that makes Onyx Base work on serverless:
 * the pinned Telegram document IS the database. Every write re-pins it;
 * every cold boot reads it back. Free + unlimited (Telegram is free, and
 * documents support up to 50 MB / 2 GB).
 */
export function buildIdentityManifest(): string {
  const manifest: IdentityManifest = {
    cloudkv: true,
    version: 3,
    exportedAt: new Date().toISOString(),
    users: store.users,
    apiKeys: store.apiKeys,
    records: store.records,
    logs: store.logs,
    files: store.files,
    shareTokens: store.shareTokens,
    collectionNames: store.collectionNames,
    telegramConfigs: store.telegramConfigs,
    adminKeys: store.adminKeys,
  }
  return JSON.stringify(manifest)
}

/**
 * Push the current FULL-state manifest to Telegram as the chat's pinned
 * **document**. Fire-and-forget — never blocks the caller. Uses env Telegram
 * creds by default (the shared platform vault). This is the "save everything
 * to Telegram automatically" half of the durability contract.
 *
 * v2: uses `sendAndPinFullState` (document upload) instead of
 * `sendAndPinManifest` (text message) so the entire store — records, logs,
 * files, etc. — fits (Telegram text messages cap at 4096 chars; documents
 * support 50 MB / 2 GB).
 *
 * NOTE: this writes to the SERVER's env Telegram chat. That chat is private
 * to the operator and NOT accessible to end users.
 */
export function syncIdentityToTelegram(chatId?: string, botToken?: string, botApiBaseUrl?: string): Promise<number | null> {
  const json = buildIdentityManifest()
  return sendAndPinFullState(json, chatId, botToken, botApiBaseUrl)
}

/**
 * Debounced full-state sync. Multiple mutations within a short window (e.g. a
 * batch of record writes) collapse into a single Telegram document upload.
 * This prevents hammering Telegram's API on rapid writes while still keeping
 * the pinned manifest current within ~1 second of the last mutation.
 *
 * Every record/file/log/share/collection mutation calls this instead of
 * syncIdentityToTelegram directly — so the full-state document always
 * reflects the latest store state, and a serverless cold boot can rehydrate
 * EVERYTHING from it.
 */
let syncTimer: ReturnType<typeof setTimeout> | null = null
let fullStateSyncInFlight: Promise<unknown> | null = null
let fullStateSyncDirty = false

/**
 * Run the full-state sync immediately. If a push is already in flight, the
 * caller's state change is recorded via the dirty flag and the in-flight loop
 * re-pushes the LATEST state after the current upload settles — a flush
 * requested mid-flight can never be silently swallowed by the dedupe.
 */
function runFullStateSyncNow(chatId?: string, botToken?: string, botApiBaseUrl?: string): Promise<unknown> {
  if (fullStateSyncInFlight) {
    fullStateSyncDirty = true
    return fullStateSyncInFlight
  }
  const p = (async () => {
    do {
      fullStateSyncDirty = false
      try {
        await syncIdentityToTelegram(chatId, botToken, botApiBaseUrl)
      } catch (err) {
        console.error('[store] scheduled full-state sync failed:', err)
      }
    } while (fullStateSyncDirty)
  })().finally(() => {
    fullStateSyncInFlight = null
  })
  fullStateSyncInFlight = p
  return p
}

/**
 * Durability guard for serverless: Vercel freezes the function right after
 * the response — a 1s debounce timer scheduled during a FAST mutating
 * request may NEVER fire, silently losing the write from the durable
 * Telegram manifest (it would only exist in that instance's ephemeral
 * memory). `after()` (next/server) is the platform-blessed primitive that
 * extends the function's lifetime past the response; we register a callback
 * that flushes any pending sync before the freeze.
 *
 * Outside a request context (scripts, dev shell) this is a no-op — the
 * long-lived process always runs its timers anyway.
 */
function keepAliveUntilSyncFlushed(flush: () => Promise<unknown>): void {
  try {
    void import('next/server')
      .then((mod) => {
        try {
          const after = (mod as { after?: (cb: () => Promise<unknown>) => void }).after
          if (typeof after !== 'function') return
          after(async () => {
            try {
              await flush()
            } catch {
              /* already logged inside the flush impl */
            }
          })
        } catch {
          /* after() throws outside a request scope (scripts/tests) — the
             plain debounce timer is the fallback there. */
        }
      })
      .catch(() => {
        /* 'next/server' unavailable (bun script context) — timer fallback. */
      })
  } catch {
    /* dynamic import unavailable (edge/test env) — timer path still works */
  }
}

/** Await any pending (debounced or in-flight) full-state sync. */
export async function flushFullStateSync(): Promise<void> {
  if (syncTimer) {
    clearTimeout(syncTimer)
    syncTimer = null
  }
  await runFullStateSyncNow()
}

export function scheduleFullStateSync(chatId?: string, botToken?: string, botApiBaseUrl?: string): void {
  if (syncTimer) clearTimeout(syncTimer)
  syncTimer = setTimeout(() => {
    syncTimer = null
    void runFullStateSyncNow(chatId, botToken, botApiBaseUrl)
  }, 1000)
  // Serverless freeze guard — flush before this function gets frozen.
  keepAliveUntilSyncFlushed(async () => {
    if (syncTimer) {
      clearTimeout(syncTimer)
      syncTimer = null
    }
    await runFullStateSyncNow(chatId, botToken, botApiBaseUrl)
  })
}

// ─── Per-user manifest (custom-chat recovery) ────────────────────────────────
//
// When a user configures their OWN Telegram chat ID + bot token (Settings →
// Telegram chat ID), we push a manifest containing ONLY that user's record +
// their API keys + their password hash to THEIR chat as the pinned message.
// This is the user-facing recovery path: they can open their own Telegram
// chat, copy the pinned CLOUDKV_IDENTITY_MANIFEST message, and paste it into
// the "Lost your key?" box to restore. It also lets us auto-rehydrate their
// keys on email+password login (we know which chat belongs to them).

interface UserManifest {
  cloudkv: true
  version: 1
  scope: 'user'
  exportedAt: string
  user: UserRecord
  apiKeys: ApiKeyRecord[]
}

/** Build a manifest containing ONLY one user + their keys (for their chat). */
export function buildUserManifest(dbUserId: string): string | null {
  const user = store.users.find((u) => u.id === dbUserId)
  if (!user) return null
  const apiKeys = store.apiKeys.filter((k) => k.userId === dbUserId)
  const manifest: UserManifest = {
    cloudkv: true,
    version: 1,
    scope: 'user',
    exportedAt: new Date().toISOString(),
    user,
    apiKeys,
  }
  return JSON.stringify(manifest)
}

/**
 * Push the per-user manifest to the user's OWN custom Telegram chat (if they
 * have one configured). No-op when the user has no custom chat/bot token.
 * Fire-and-forget — never blocks the caller.
 */
export async function syncUserIdentityToTelegram(dbUserId: string): Promise<number | null> {
  const config = getTelegramConfig(dbUserId)
  // Need BOTH a custom chat id AND a custom bot token for the user to own
  // and be able to read back the manifest. With only a chat id (and the
  // server's env bot token), the bot can write but the user can't pin/read
  // via their own bot — so we skip the per-user push in that case.
  if (!config || !config.chatId.trim() || !config.hasCustomBotToken || !config.botToken) {
    return null
  }
  const json = buildUserManifest(dbUserId)
  if (!json) return null
  const botApiBaseUrl = config.botApiBaseUrl?.trim() || ''
  return sendAndPinManifest(json, config.chatId.trim(), config.botToken.trim(), botApiBaseUrl)
}

/**
 * Fetch + restore the per-user manifest from the user's OWN custom Telegram
 * chat. Used on email+password login to recover any keys that aren't in the
 * local store (e.g. after a sandbox reset wiped db/cloudkv.json but the user
 * had configured their own chat). Best-effort, never throws.
 */
export async function rehydrateUserFromTelegram(dbUserId: string): Promise<{
  attempted: boolean
  usersRestored: number
  keysRestored: number
  error?: string
}> {
  const config = getTelegramConfig(dbUserId)
  if (!config || !config.chatId.trim() || !config.hasCustomBotToken || !config.botToken) {
    return { attempted: false, usersRestored: 0, keysRestored: 0 }
  }
  const json = await fetchPinnedManifest(config.chatId.trim(), config.botToken.trim(), config.botApiBaseUrl?.trim() || '')
  if (json === null) {
    return { attempted: false, usersRestored: 0, keysRestored: 0 }
  }
  // A user manifest has scope:'user' and a single `user` field. Wrap it into
  // the array shape restoreIdentityFromBackup expects so we can reuse the
  // dedup + insert logic.
  try {
    const parsed = JSON.parse(json) as Partial<UserManifest> & { users?: UserRecord[]; apiKeys?: ApiKeyRecord[] }
    if (parsed && parsed.cloudkv === true && parsed.scope === 'user' && parsed.user) {
      const wrapped = JSON.stringify({
        cloudkv: true,
        version: 1,
        exportedAt: parsed.exportedAt ?? new Date().toISOString(),
        users: [parsed.user],
        apiKeys: parsed.apiKeys ?? [],
      })
      const result = restoreIdentityFromBackup(wrapped)
      if (result.ok && (result.usersRestored || result.keysRestored)) {
        console.log(`[store] rehydrated user ${dbUserId}: +${result.usersRestored} user(s), +${result.keysRestored} key(s) from their custom Telegram chat`)
      }
      return {
        attempted: true,
        usersRestored: result.usersRestored,
        keysRestored: result.keysRestored,
        error: result.error,
      }
    }
    // Fall through to the standard array-shape restore (env manifest format).
    const result = restoreIdentityFromBackup(json)
    return {
      attempted: true,
      usersRestored: result.usersRestored,
      keysRestored: result.keysRestored,
      error: result.error,
    }
  } catch (err) {
    return { attempted: true, usersRestored: 0, keysRestored: 0, error: (err as Error).message }
  }
}

interface ParsedManifest {
  cloudkv?: boolean
  version?: number
  users?: Array<Partial<UserRecord> & { id?: string; userId?: string }>
  apiKeys?: Array<Partial<ApiKeyRecord> & { id?: string; key?: string; userId?: string }>
  /** v2+: full app state. */
  records?: RecordEntry[]
  logs?: LogEntry[]
  files?: FileRecord[]
  shareTokens?: ShareTokenRecord[]
  collectionNames?: CollectionNameRecord[]
  telegramConfigs?: TelegramConfigRecord[]
  adminKeys?: AdminKeyRecord[]
}

/**
 * Rehydrate the local store from a Telegram pinned manifest (or a pasted
 * backup blob). Idempotent: users / keys that already exist locally are left
 * untouched; only missing ones are inserted. Returns a summary of what was
 * restored. This is the "fetch and match whenever it's needed" half.
 *
 * v2: also restores records, logs, files, shareTokens, collectionNames,
 * telegramConfigs, and adminKeys — so a serverless cold boot (where
 * /tmp/cloudkv.json is ephemeral) recovers the ENTIRE app state, not just
 * identity. Items are matched by their unique `id` (or composite key for
 * records) so re-running a restore never creates duplicates.
 */
export function restoreIdentityFromBackup(rawJson: string): {
  ok: boolean
  usersRestored: number
  keysRestored: number
  recordsRestored: number
  logsRestored: number
  filesRestored: number
  error?: string
} {
  let parsed: ParsedManifest & { scope?: string; user?: UserRecord }
  try {
    parsed = JSON.parse(rawJson) as ParsedManifest & { scope?: string; user?: UserRecord }
  } catch (err) {
    return { ok: false, usersRestored: 0, keysRestored: 0, recordsRestored: 0, logsRestored: 0, filesRestored: 0, error: 'Invalid JSON: ' + (err as Error).message }
  }
  if (!parsed || parsed.cloudkv !== true) {
    return { ok: false, usersRestored: 0, keysRestored: 0, recordsRestored: 0, logsRestored: 0, filesRestored: 0, error: 'Not a Onyx Base identity manifest.' }
  }

  // ─── Normalize the user-scope manifest shape ──────────────────────────────
  // A pinned manifest may be in either of two shapes:
  //   1. ENV / global manifest: { cloudkv:true, users:[...], apiKeys:[...] }
  //   2. Per-user manifest:     { cloudkv:true, scope:'user', user:{...}, apiKeys:[...] }
  // Case 2 happens when the same chat was used as BOTH the env-default chat AND
  // a user's custom-per-user chat (the syncUserIdentityToTelegram path pinned a
  // user-scope manifest over the env manifest). Without this normalization,
  // restoreIdentityFromBackup would silently reject the manifest as "not a Onyx
  // Base identity manifest" because `Array.isArray(parsed.users)` is false.
  // That in turn caused authenticate() to return null on every request — the
  // exact "Unauthorized" bug the user was seeing despite having a valid pinned
  // manifest in Telegram. Wrap case 2 into case 1 so the existing dedup + insert
  // logic handles both formats identically.
  if (!Array.isArray(parsed.users) && parsed.scope === 'user' && parsed.user) {
    parsed = {
      ...parsed,
      users: [parsed.user],
    } as ParsedManifest & { scope?: string; user?: UserRecord }
  }

  if (!Array.isArray(parsed.users) || !Array.isArray(parsed.apiKeys)) {
    return { ok: false, usersRestored: 0, keysRestored: 0, recordsRestored: 0, logsRestored: 0, filesRestored: 0, error: 'Not a Onyx Base identity manifest.' }
  }

  let usersRestored = 0
  let keysRestored = 0
  let recordsRestored = 0
  let logsRestored = 0
  let filesRestored = 0

  for (const u of parsed.users) {
    if (!u.id || !u.userId) continue
    const exists = store.users.some((x) => x.id === u.id || x.userId === u.userId)
    if (exists) {
      // If the local user is missing a password hash but the backup has one,
      // backfill it so the user can still do email+password recovery after a
      // partial restore.
      if (u.passwordHash) {
        const local = store.users.find((x) => x.id === u.id || x.userId === u.userId)
        if (local && !local.passwordHash) {
          local.passwordHash = u.passwordHash
          local.updatedAt = new Date().toISOString()
          usersRestored++
        }
      }
      continue
    }
    store.users.push({
      id: u.id,
      userId: u.userId,
      name: u.name ?? null,
      email: u.email ?? null,
      passwordHash: u.passwordHash ?? null,
      plan: u.plan ?? 'unlimited',
      createdAt: u.createdAt ?? new Date().toISOString(),
      updatedAt: u.updatedAt ?? u.createdAt ?? new Date().toISOString(),
    })
    usersRestored++
  }

  for (const k of parsed.apiKeys) {
    if (!k.id || !k.key || !k.userId) continue
    const exists = store.apiKeys.some((x) => x.id === k.id || x.key === k.key)
    if (exists) {
      // v2→v3 migration: backfill new fields on a pre-existing local key that
      // was restored from an older manifest and is still missing them.
      const local = store.apiKeys.find((x) => x.id === k.id || x.key === k.key)
      if (local) {
        if (!Array.isArray(local.scopes)) local.scopes = Array.isArray(k.scopes) ? k.scopes : []
        if (local.expiresAt === undefined) local.expiresAt = k.expiresAt ?? null
        if (!Array.isArray(local.collectionAllowList))
          local.collectionAllowList = Array.isArray(k.collectionAllowList) ? k.collectionAllowList : []
        if (!Array.isArray(local.tableAllowList))
          local.tableAllowList = Array.isArray(k.tableAllowList) ? k.tableAllowList : []
        if (local.rateLimitPerMin === undefined) local.rateLimitPerMin = k.rateLimitPerMin ?? null
        if (local.rateLimitMbPerDay === undefined) local.rateLimitMbPerDay = k.rateLimitMbPerDay ?? null
      }
      continue
    }
    // v3 restored key (with v2 manifest fields defaulted for safety).
    store.apiKeys.push({
      id: k.id,
      key: k.key,
      name: k.name ?? 'restored',
      userId: k.userId,
      createdAt: k.createdAt ?? new Date().toISOString(),
      lastUsedAt: k.lastUsedAt ?? null,
      revoked: k.revoked ?? false,
      scopes: Array.isArray(k.scopes) ? k.scopes.filter((s) => ALL_API_KEY_SCOPES.includes(s)) : [],
      expiresAt: k.expiresAt ?? null,
      collectionAllowList: Array.isArray(k.collectionAllowList) ? k.collectionAllowList : [],
      tableAllowList: Array.isArray(k.tableAllowList) ? k.tableAllowList : [],
      rateLimitPerMin: k.rateLimitPerMin ?? null,
      rateLimitMbPerDay: k.rateLimitMbPerDay ?? null,
    })
    keysRestored++
  }

  // ── v2: restore records (match by userId + collection + key) ──
  if (Array.isArray(parsed.records)) {
    for (const r of parsed.records) {
      if (!r || !r.userId || !r.collection || !r.key) continue
      const exists = store.records.some(
        (x) => x.userId === r.userId && x.collection === r.collection && x.key === r.key,
      )
      if (exists) continue
      store.records.push({
        id: r.id || (r.userId + ':' + r.collection + ':' + r.key),
        userId: r.userId,
        collection: r.collection,
        key: r.key,
        value: r.value ?? '',
        valueType: r.valueType ?? 'string',
        telegramMessageId: r.telegramMessageId ?? null,
        createdAt: r.createdAt ?? new Date().toISOString(),
        updatedAt: r.updatedAt ?? r.createdAt ?? new Date().toISOString(),
      })
      recordsRestored++
    }
  }

  // ── v2: restore logs (match by id) ──
  // (log counters cache invalidated at the end of this restore — see below)
  if (Array.isArray(parsed.logs)) {
    for (const l of parsed.logs) {
      if (!l || !l.id) continue
      if (store.logs.some((x) => x.id === l.id)) continue
      store.logs.push({
        id: l.id,
        userId: l.userId ?? '',
        action: l.action ?? 'unknown',
        key: l.key ?? null,
        detail: l.detail ?? null,
        source: l.source ?? 'api',
        ip: l.ip ?? null,
        createdAt: l.createdAt ?? new Date().toISOString(),
      })
      logsRestored++
    }
  }

  // PERF cache hygiene: foreign logs were just appended — drop the lazy
  // per-user log counters so the cap-trim bookkeeping rebuilds from truth.
  invalidateLogCounters()

  // ── v2: restore files (match by id) ──
  if (Array.isArray(parsed.files)) {
    for (const f of parsed.files) {
      if (!f || !f.id) continue
      if (store.files.some((x) => x.id === f.id)) continue
      store.files.push(f as FileRecord)
      filesRestored++
    }
  }

  // ── v2: restore shareTokens (match by id) ──
  if (Array.isArray(parsed.shareTokens)) {
    for (const t of parsed.shareTokens) {
      if (!t || !t.id) continue
      if (store.shareTokens.some((x) => x.id === t.id)) continue
      store.shareTokens.push(t as ShareTokenRecord)
    }
  }

  // ── v2: restore collectionNames (match by userId + name) ──
  if (Array.isArray(parsed.collectionNames)) {
    for (const c of parsed.collectionNames) {
      if (!c || !c.userId || !c.name) continue
      if (store.collectionNames.some((x) => x.userId === c.userId && x.name === c.name)) continue
      store.collectionNames.push({
        userId: c.userId,
        name: c.name,
        createdAt: c.createdAt ?? new Date().toISOString(),
      })
    }
  }

  // ── v2: restore telegramConfigs (match by userId) ──
  if (Array.isArray(parsed.telegramConfigs)) {
    for (const tc of parsed.telegramConfigs) {
      if (!tc || !tc.userId) continue
      if (store.telegramConfigs.some((x) => x.userId === tc.userId)) continue
      store.telegramConfigs.push(tc as TelegramConfigRecord)
    }
  }

  // ── v2: restore adminKeys (match by key) ──
  if (Array.isArray(parsed.adminKeys)) {
    for (const ak of parsed.adminKeys) {
      if (!ak || !ak.key) continue
      if (store.adminKeys.some((x) => x.key === ak.key)) continue
      store.adminKeys.push({
        id: ak.id ?? ('admin_' + ak.key.slice(-8)),
        key: ak.key,
        label: ak.label ?? 'restored',
        createdAt: ak.createdAt ?? new Date().toISOString(),
        createdBy: ak.createdBy ?? 'restored',
        promotedFromUserId: ak.promotedFromUserId ?? null,
        promotedFromUserEmail: ak.promotedFromUserEmail ?? null,
        revoked: ak.revoked ?? false,
      })
    }
  }

  if (usersRestored || keysRestored || recordsRestored || logsRestored || filesRestored) saveToDisk()
  return { ok: true, usersRestored, keysRestored, recordsRestored, logsRestored, filesRestored }
}

/**
 * Fetch the pinned identity manifest from Telegram (via getChat) and restore
 * any missing users / keys into the local store. Best-effort: returns a
 * summary but never throws. Used on cold boot and on auth miss.
 *
 * v2: also restores records, logs, files, shareTokens, collectionNames,
 * telegramConfigs, adminKeys — the ENTIRE app state. This is what makes
 * Onyx Base durable on serverless (Vercel): every cold boot pulls the full
 * state from the pinned Telegram document.
 */
export async function rehydrateFromTelegram(chatId?: string, botToken?: string, botApiBaseUrl?: string): Promise<{
  attempted: boolean
  usersRestored: number
  keysRestored: number
  recordsRestored: number
  logsRestored: number
  filesRestored: number
  error?: string
}> {
  const json = await fetchPinnedManifest(chatId, botToken, botApiBaseUrl)
  if (json === null) {
    console.warn('[store] rehydrateFromTelegram: no pinned manifest found in chat', chatId ?? '(env)')
    return { attempted: false, usersRestored: 0, keysRestored: 0, recordsRestored: 0, logsRestored: 0, filesRestored: 0 }
  }
  const result = restoreIdentityFromBackup(json)
  if (!result.ok) {
    console.warn('[store] rehydrateFromTelegram: restoreIdentityFromBackup rejected the manifest:', result.error)
  } else if (result.usersRestored || result.keysRestored || result.recordsRestored || result.logsRestored || result.filesRestored) {
    console.log(`[store] rehydrated from Telegram: ${result.usersRestored} user(s), ${result.keysRestored} apikey(s), ${result.recordsRestored} record(s), ${result.logsRestored} log(s), ${result.filesRestored} file(s)`)
  } else {
    console.log('[store] rehydrateFromTelegram: manifest was already in sync (0 new entries restored)')
  }
  return {
    attempted: true,
    usersRestored: result.usersRestored,
    keysRestored: result.keysRestored,
    recordsRestored: result.recordsRestored,
    logsRestored: result.logsRestored,
    filesRestored: result.filesRestored,
    error: result.error,
  }
}

// ─── V4: Per-account manifests ───────────────────────────────────────────────
//
// V4 splits the single full-state document into one document PER ACCOUNT,
// coordinated by a tiny pinned index. This section implements:
//   - buildAccountManifest(userId): serialize one account's data.
//   - syncAccountManifestToTelegram(userId): upload + index update for one account.
//   - rehydrateAccountFromTelegram(userId): fetch + restore one account.
//   - migrateV3ToV4(): one-time split of the legacy full-state blob.
//   - scheduleAccountSync(userId): debounced per-account sync (replaces the
//     global scheduleFullStateSync for V4-mode writes).
//
// The V3 full-state path (buildIdentityManifest / syncIdentityToTelegram /
// rehydrateFromTelegram) is KEPT for backward compatibility and as a fallback.
// V4 does NOT delete the V3 pinned document — it just unpins it (by pinning
// the V4 index on top) and leaves it in the chat history as a backup.

/** In-memory cache of the V4 account index (survives across requests). */
let accountIndexCache: AccountIndex | null = null
let accountIndexCacheAt = 0
const ACCOUNT_INDEX_CACHE_TTL_MS = 60_000

/** True once we've confirmed the pinned message is a V4 index (set by fetchAccountIndex). */
let v4ModeActive = false

/**
 * Build the V4 manifest for a single account (or the __system__ account).
 * Returns null if the account doesn't exist locally.
 */
export function buildAccountManifest(userId: string): AccountManifest | null {
  // __system__ account: admin user + admin keys + any apiKeys owned by 'admin'.
  if (userId === SYSTEM_ACCOUNT_ID) {
    return {
      cloudkv: true,
      kind: 'account-manifest',
      version: 4,
      userId: SYSTEM_ACCOUNT_ID,
      exportedAt: new Date().toISOString(),
      user: null,
      apiKeys: store.apiKeys.filter((k) => k.userId === ADMIN_DB_USER_ID),
      records: [],
      logs: store.logs.filter((l) => l.userId === ADMIN_DB_USER_ID),
      files: [],
      shareTokens: [],
      collectionNames: [],
      telegramConfigs: [],
      adminKeys: store.adminKeys,
      tombstones: store.recordTombstones.filter((t) => t.userId === ADMIN_DB_USER_ID),
    }
  }
  // Regular user account: match by public userId (usr_xxx).
  const user = store.users.find((u) => u.userId === userId && u.id !== ADMIN_DB_USER_ID)
  if (!user) return null
  return {
    cloudkv: true,
    kind: 'account-manifest',
    version: 4,
    userId: user.userId,
    exportedAt: new Date().toISOString(),
    user,
    apiKeys: store.apiKeys.filter((k) => k.userId === user.id),
    records: store.records.filter((r) => r.userId === user.id),
    logs: store.logs.filter((l) => l.userId === user.id),
    files: store.files.filter((f) => f.userId === user.id),
    shareTokens: store.shareTokens.filter((t) => t.userId === user.id),
    collectionNames: store.collectionNames.filter((c) => c.userId === user.id),
    telegramConfigs: store.telegramConfigs.filter((t) => t.userId === user.id),
    tombstones: store.recordTombstones.filter((t) => t.userId === user.id),
  }
}

// ─── legacy V6 store adapter ──────────────────────────────────────────────────
//
// The V6 chat engine (src/lib/v7/legacy-chat.ts) needs store access (build/restore
// manifests, rev bookkeeping, the serverless keepAlive) but must NOT import
// this module (we import IT for sync routing). It receives this adapter at
// init instead — one-way dependency, no cycle.

/** Resolve a V6 account key (public userId or __system__) to the internal dbUserId. */
function dbUserIdForAccount(publicUserId: string): string | null {
  if (publicUserId === SYSTEM_ACCOUNT_ID) return ADMIN_DB_USER_ID
  const u = store.users.find((x) => x.userId === publicUserId)
  return u ? u.id : null
}

registerLegacyV6StoreAdapter({
  tombstoneTtlMs: TOMBSTONE_TTL_MS,
  buildCoreManifest(userId) {
    const m = buildAccountManifest(userId)
    return m ? { ...m, records: [] } : null
  },
  buildFullManifest(userId) {
    return buildAccountManifest(userId)
  },
  localRecords(userId) {
    const db = dbUserIdForAccount(userId)
    return db ? store.records.filter((r) => r.userId === db) : []
  },
  restoreManifest(m) {
    return restoreAccountManifest(m)
  },
  lastDurableRev(userId) {
    return lastDurableRev.get(userId)
  },
  noteDurable(userId, entry) {
    lastDurableRev.set(userId, entry.messageId)
  },
  keepAlive(fn) {
    keepAliveUntilSyncFlushed(fn)
  },
})

// ─── V7 'Ignis' (IgnisDB LSM-Tree) engine registry + store adapter ───────────
//
// The engine registry is globalThis-cached (survives dev HMR reloads). Each
// engine owns ONE account's records with byte-budgeted tiers (hot LRU cache,
// parsed-segment LRU, MemTable) — the account's records NEVER materialize
// into store.records, which is what keeps RAM fixed at 64–128MB regardless
// of dataset size. The registry itself is LRU-capped so account count can't
// blow the budget either.

interface V7EngineRegEntry {
  engine: LsmEngine
  lastAccess: number
}

const globalForV7 = globalThis as unknown as { __onyxbaseV7Engines?: Map<string, V7EngineRegEntry> }
const v7Engines: Map<string, V7EngineRegEntry> = globalForV7.__onyxbaseV7Engines ?? new Map()
globalForV7.__onyxbaseV7Engines = v7Engines

/** Max concurrent per-account engines (LRU-evicted past this — Vercel hobby
 * runs ~1 warm instance with a handful of active accounts). */
const V7_ENGINE_REGISTRY_MAX = 16

/** DATA_DIR-scoped directory for the engines' local WALs (dev crash recovery). */
const LSM_DIR = path.join(DATA_DIR, 'lsm')
try {
  fs.mkdirSync(LSM_DIR, { recursive: true })
} catch {
  /* serverless /tmp always exists; dev cwd always writable */
}

/** The engine for a dbUserId, or null when none exists (pre-migration). */
function v7EngineForDb(dbUserId: string): LsmEngine | null {
  const e = v7Engines.get(dbUserId)
  if (!e) return null
  e.lastAccess = Date.now()
  return e.engine
}

// ─── V8 'Fusion' engine registry ────────────────────────────────────────────
//
// V8 Fusion is THE record engine: record reads/writes go through
// recordEngineForDb (the V8 registry first, the legacy V7 registry only for
// accounts still pending their first V8 migration). The sync funnel
// (syncAccountManifestToTelegram) always routes to syncV8Account, which
// migrates V4/V6/V7 pins to the Fusion layout on their first flush.

interface V8EngineRegEntry {
  engine: V8FusionEngine
  lastAccess: number
}

const globalForV8 = globalThis as unknown as { __onyxbaseV8Engines?: Map<string, V8EngineRegEntry> }
const v8Engines: Map<string, V8EngineRegEntry> = globalForV8.__onyxbaseV8Engines ?? new Map()
globalForV8.__onyxbaseV8Engines = v8Engines

/** The record engine for a dbUserId: V8 Fusion first, legacy V7 second. */
function recordEngineForDb(dbUserId: string): LsmEngine | V8FusionEngine | null {
  const v8 = v8Engines.get(dbUserId)
  if (v8) {
    v8.lastAccess = Date.now()
    return v8.engine
  }
  const e = v7Engines.get(dbUserId)
  if (e) {
    e.lastAccess = Date.now()
    return e.engine
  }
  return null
}

/** Get-or-create the account's V8 Fusion engine (public userId form). */
function obtainV8Engine(userId: string): V8FusionEngine | null {
  const db = dbUserIdForAccount(userId)
  if (!db) return null
  const existing = v8Engines.get(db)
  if (existing) {
    existing.lastAccess = Date.now()
    return existing.engine
  }
  const engine = new V8FusionEngine({ dbUserId: db, publicUserId: userId })
  v8Engines.set(db, { engine, lastAccess: Date.now() })
  // LRU-evict idle engines past the registry cap — engines with pending
  // writes are never evicted (they ARE this instance's unflushed state).
  if (v8Engines.size > V7_ENGINE_REGISTRY_MAX) {
    let oldestKey: string | null = null
    let oldestAt = Infinity
    for (const [k, v] of v8Engines) {
      if (v.lastAccess < oldestAt) {
        oldestAt = v.lastAccess
        oldestKey = k
      }
    }
    if (oldestKey) {
      const evicted = v8Engines.get(oldestKey)
      if (evicted && evicted.engine.walOpsPending > 0) {
        // keep — has pending local state
      } else {
        v8Engines.delete(oldestKey)
      }
    }
  }
  return engine
}

/** Document IO for the V8 engine, bound to the account's Telegram config. */
function makeV8DocIo(userId: string): V8DocIo | null {
  const db = dbUserIdForAccount(userId)
  if (!db) return null
  const chatId = resolveChatId(db)
  const botToken = resolveBotToken(db)
  const botApiBaseUrl = resolveBotApiBaseUrl(db)
  return {
    uploadDoc: (json, fileName, caption) =>
      sendGzippedJsonDocument(json, fileName, caption, chatId, botToken, botApiBaseUrl),
    downloadDocText: (fileId) => downloadJsonDocument(fileId, botToken, botApiBaseUrl),
    deleteDocQuiet: (messageId) => deleteTelegramMessageQuiet(messageId, chatId, botToken, botApiBaseUrl),
  }
}

/** Sanitize a dbUserId for filesystem use (local WAL path only). */
function safeFsId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
}

/** Get-or-create the engine for a PUBLIC userId (usr_xxx / __system__). */
function obtainV7Engine(userId: string): LsmEngine | null {
  const db = dbUserIdForAccount(userId)
  if (!db) return null
  const existing = v7Engines.get(db)
  if (existing) {
    existing.lastAccess = Date.now()
    return existing.engine
  }
  const engine = new LsmEngine({
    dbUserId: db,
    publicUserId: userId,
    walPath: path.join(LSM_DIR, `wal-${safeFsId(db)}.log`),
  })
  v7Engines.set(db, { engine, lastAccess: Date.now() })
  // LRU-evict idle engines past the registry cap (engines are pure caches —
  // unsealed ops live in the engine MemTable, which survives via the sync
  // doc's durability superset; rehydrate rebuilds from the pinned tip).
  if (v7Engines.size > V7_ENGINE_REGISTRY_MAX) {
    let oldestKey: string | null = null
    let oldestAt = Infinity
    for (const [k, v] of v7Engines) {
      if (v.lastAccess < oldestAt) {
        oldestAt = v.lastAccess
        oldestKey = k
      }
    }
    if (oldestKey) {
      const evicted = v7Engines.get(oldestKey)
      v7Engines.delete(oldestKey)
      // Evicting an engine with unsealed ops would LOSE them (they are this
      // instance's pending writes). Only evict fully-sealed engines; else
      // keep it (the cap is a soft defense, not a hard wall).
      if (evicted && evicted.engine.walOpsPending > 0) {
        v7Engines.set(oldestKey, evicted) // keep — has pending local state
      } else {
        evicted?.engine.dispose()
      }
    }
  }
  return engine
}

/** Build the Telegram segment IO bound to the account's chat/bot config. */
function makeSegmentIo(userId: string): LsmSegmentIo | null {
  const db = dbUserIdForAccount(userId)
  if (!db) return null
  const chatId = resolveChatId(db)
  const botToken = resolveBotToken(db)
  const botApiBaseUrl = resolveBotApiBaseUrl(db)
  return {
    uploadSegment: (raw, hint) =>
      sendGzippedDocument(
        raw,
        `onyxbase-v7-${userId}-seg-${hint}.sst.gz`,
        `${V7_SEGMENT_MARKER}\nuserId=${userId}`,
        chatId,
        botToken,
        botApiBaseUrl,
      ),
    downloadSegment: (fileId) => downloadDocumentBytes(fileId, botToken, botApiBaseUrl),
    deleteSegment: (messageId) => deleteTelegramMessage(messageId, chatId, botToken, botApiBaseUrl),
  }
}

registerV7StoreAdapter({
  tombstoneTtlMs: TOMBSTONE_TTL_MS,
  buildCoreManifest(userId) {
    const m = buildAccountManifest(userId)
    return m ? { ...m, records: [] } : null
  },
  buildFullManifest(userId) {
    return buildAccountManifest(userId)
  },
  restoreCoreManifest(m) {
    return restoreAccountManifest({ ...m, records: [] })
  },
  engineFor(userId) {
    return obtainV7Engine(userId)
  },
  makeSegmentIo(userId) {
    return makeSegmentIo(userId)
  },
  purgeLocalRecords(userId) {
    const db = dbUserIdForAccount(userId)
    if (!db) return 0
    const before = store.records.length
    store.records = store.records.filter((r) => r.userId !== db)
    const removed = before - store.records.length
    if (removed > 0) saveToDisk()
    return removed
  },
  lastDurableRev(userId) {
    return lastDurableRev.get(userId)
  },
  noteDurable(userId, entry) {
    lastDurableRev.set(userId, entry.messageId)
  },
  keepAlive(fn) {
    keepAliveUntilSyncFlushed(fn)
  },
})

// ─── V8 'Fusion' store adapter (same pattern as the V7 one — no import cycle) ─
registerV8StoreAdapter({
  buildCoreManifest(userId) {
    const m = buildAccountManifest(userId)
    return m ? { ...m, records: [] } : null
  },
  restoreCoreManifest(m) {
    return restoreAccountManifest({ ...m, records: [] })
  },
  engineForV8(userId) {
    return obtainV8Engine(userId)
  },
  makeDocIo(userId) {
    return makeV8DocIo(userId)
  },
  async collectMigrationRecords(userId) {
    // Migration source: the union of EVERY local source — the legacy V7
    // engine's FULL scan (transient) and store.records leftovers FIRST, the
    // V8 engine's OWN live content LAST. Order is authority: a Map's LAST set
    // of a key wins, so the V8 engine — the LIVE in-memory state including
    // writes that landed mid-migration — has FINAL say. (The reverse order let
    // a stale legacy row clobber a just-written value: re-run migration
    // attempts re-imported `dark` over a live `light` write — the
    // read-after-update staleness bug.)
    const db = dbUserIdForAccount(userId)
    if (!db) return []
    const map = new Map<string, RecordEntry>()
    const v7 = v7Engines.get(db)?.engine ?? null
    let records: RecordEntry[] = []
    try {
      if (v7) records = await v7.scan()
    } catch {
      records = []
    }
    for (const r of records) map.set(`${r.collection}|${r.key}`, r)
    for (const r of store.records) {
      if (r.userId !== db) continue
      map.set(`${r.collection}|${r.key}`, r)
    }
    const v8 = v8Engines.get(db)?.engine ?? null
    if (v8) {
      try {
        for (const r of v8.scanSync()) map.set(`${r.collection}|${r.key}`, r)
      } catch {
        /* best-effort union — legacy sources alone still migrate */
      }
    }
    return [...map.values()]
  },
  disposeLegacyEngine(userId) {
    const db = dbUserIdForAccount(userId)
    if (!db) return
    const e = v7Engines.get(db)
    if (e) {
      v7Engines.delete(db)
      try {
        e.engine.dispose()
      } catch {
        /* best-effort */
      }
    }
  },
  purgeLocalRecords(userId) {
    const db = dbUserIdForAccount(userId)
    if (!db) return 0
    const before = store.records.length
    store.records = store.records.filter((r) => r.userId !== db)
    const removed = before - store.records.length
    if (removed > 0) saveToDisk()
    return removed
  },
  hasLegacyLocalState(userId) {
    const db = dbUserIdForAccount(userId)
    if (!db) return false
    return store.records.some((r) => r.userId === db)
  },
  lastDurableRev(userId) {
    return lastDurableRev.get(userId)
  },
  noteDurableV8(userId, entry) {
    lastDurableRev.set(userId, entry.messageId)
    lastPinnedSha.delete(userId)
  },
  keepAlive(fn) {
    keepAliveUntilSyncFlushed(fn)
  },
  rescheduleSync(userId) {
    scheduleAccountSync(userId)
  },
})

/**
 * Restore a single V4 account manifest into the local store — MERGE
 * semantics (the old add-only restore could neither update stale values nor
 * apply deletes, so instances diverged permanently):
 * - tombstones union in first; anything they shadow is dropped, never added.
 * - records/files: missing ones are added; remote-NEWER ones overwrite local.
 * - apiKeys/shareTokens/adminKeys: missing added; revoked=OR; lastUsedAt=max.
 * - user: remote-newer wins; passwordHash backfilled from either side.
 * Idempotent. Saves to disk when anything changed. Returns ADD counts
 * (updates/shadows also persist but aren't counted as restored).
 */
function restoreAccountManifest(m: AccountManifest): {
  users: number
  apiKeys: number
  records: number
  logs: number
  files: number
} {
  let usersRestored = 0
  let keysRestored = 0
  let recordsRestored = 0
  let logsRestored = 0
  let filesRestored = 0
  let dirty = false

  // 0. Tombstones first — they govern everything below.
  const remoteTombs = asArray<RecordTombstone>(m.tombstones).filter(
    (t) => t && t.userId && t.key && (t.kind === 'record' || t.kind === 'file'),
  )
  if (remoteTombs.length > 0) {
    const before = JSON.stringify(store.recordTombstones)
    store.recordTombstones = mergeTombstoneLists(store.recordTombstones, remoteTombs, TOMBSTONE_TTL_MS)
    if (JSON.stringify(store.recordTombstones) !== before) dirty = true
  }
  const tombById = tombMap(store.recordTombstones)
  const shadowed = (
    userId: string, kind: 'record' | 'file', collection: string, key: string, updatedAt: string,
  ): boolean => {
    const del = tombById.get(`${userId}|${kind}|${collection || ''}|${key}`)
    return del !== undefined && msOf(updatedAt) < del
  }

  // User (skip for __system__).
  if (m.userId !== SYSTEM_ACCOUNT_ID && m.user) {
    const u = m.user as UserRecord
    const local = u.id && u.userId ? store.users.find((x) => x.id === u.id || x.userId === u.userId) : undefined
    if (!local) {
      if (u.id && u.userId) {
        store.users.push({
          id: u.id,
          userId: u.userId,
          name: u.name ?? null,
          email: u.email ?? null,
          passwordHash: u.passwordHash ?? null,
          plan: u.plan ?? 'unlimited',
          createdAt: u.createdAt ?? new Date().toISOString(),
          updatedAt: u.updatedAt ?? u.createdAt ?? new Date().toISOString(),
        })
        usersRestored++
        dirty = true
      }
    } else {
      if (u.passwordHash && !local.passwordHash) {
        local.passwordHash = u.passwordHash
        dirty = true
      }
      if (msOf(u.updatedAt) > msOf(local.updatedAt)) {
        local.name = u.name ?? local.name
        local.email = u.email ?? local.email
        local.plan = u.plan ?? local.plan
        if (u.passwordHash) local.passwordHash = u.passwordHash
        local.updatedAt = u.updatedAt
        dirty = true
      }
    }
  }

  // API keys: add missing + revoked-OR + lastUsedAt-max.
  for (const k of asArray<ApiKeyRecord>(m.apiKeys)) {
    if (!k.id || !k.key || !k.userId) continue
    const local = store.apiKeys.find((x) => x.id === k.id || x.key === k.key)
    if (!local) {
      store.apiKeys.push({
        id: k.id,
        key: k.key,
        name: k.name ?? 'restored',
        userId: k.userId,
        createdAt: k.createdAt ?? new Date().toISOString(),
        lastUsedAt: k.lastUsedAt ?? null,
        revoked: k.revoked ?? false,
        scopes: Array.isArray(k.scopes) ? k.scopes.filter((s) => ALL_API_KEY_SCOPES.includes(s)) : [],
        expiresAt: k.expiresAt ?? null,
        collectionAllowList: Array.isArray(k.collectionAllowList) ? k.collectionAllowList : [],
        tableAllowList: Array.isArray(k.tableAllowList) ? k.tableAllowList : [],
        rateLimitPerMin: k.rateLimitPerMin ?? null,
        rateLimitMbPerDay: k.rateLimitMbPerDay ?? null,
      })
      keysRestored++
      dirty = true
    } else {
      if (k.revoked && !local.revoked) {
        local.revoked = true
        dirty = true
      }
      const mx = maxIso(local.lastUsedAt, k.lastUsedAt)
      if (mx !== local.lastUsedAt) {
        local.lastUsedAt = mx
        dirty = true
      }
    }
  }

  // Records: add missing (unless tombstoned), overwrite when remote is newer.
  // O(n) via a position Map — the old per-record findIndex made restores
  // O(n²) (a 100k-record restore blocked the event loop for a minute+,
  // which starved every in-flight fetch into its 5s timeout and tripped
  // the flood breaker — the true engine of the import death spiral).
  //
  // V7 'Ignis' / V8 'Fusion': when the account has an engine (post-migration),
  // records restore INTO THE ENGINE (upserts — superset semantics), never
  // into store.records. This only fires on legacy-compat paths; the primary
  // V7 restore is rehydrateIgnisAccount, the V8 one rehydrateV8Account.
  {
    const dbForV7 = dbUserIdForAccount(m.userId)
    const eng = dbForV7 ? recordEngineForDb(dbForV7) : null
    if (eng) {
      const incoming = asArray<RecordEntry>(m.records).filter((r) => r && r.userId && r.collection && r.key)
      if (eng instanceof V8FusionEngine) {
        for (const r of incoming) eng.put(r)
        recordsRestored = incoming.length
      } else {
        recordsRestored = eng.ingestRecords(incoming)
      }
      if (recordsRestored > 0) dirty = true
    } else {
  const recordPos = new Map<string, number>()
  for (let i = 0; i < store.records.length; i++) {
    const x = store.records[i]
    recordPos.set(`${x.userId}|${x.collection}|${x.key}`, i)
  }
  for (const r of asArray<RecordEntry>(m.records)) {
    if (!r || !r.userId || !r.collection || !r.key) continue
    const li = recordPos.get(`${r.userId}|${r.collection}|${r.key}`)
    if (li === undefined) {
      if (shadowed(r.userId, 'record', r.collection, r.key, r.updatedAt)) continue
      const added: RecordEntry = {
        id: r.id || (r.userId + ':' + r.collection + ':' + r.key),
        userId: r.userId,
        collection: r.collection,
        key: r.key,
        value: r.value ?? '',
        valueType: r.valueType ?? 'string',
        telegramMessageId: r.telegramMessageId ?? null,
        valueRef: r.valueRef ?? null,
        createdAt: r.createdAt ?? new Date().toISOString(),
        updatedAt: r.updatedAt ?? r.createdAt ?? new Date().toISOString(),
      }
      recordPos.set(`${added.userId}|${added.collection}|${added.key}`, store.records.length)
      store.records.push(added)
      recordsRestored++
      dirty = true
    } else if (li < store.records.length && msOf(r.updatedAt) > msOf(store.records[li].updatedAt)) {
      if (shadowed(r.userId, 'record', r.collection, r.key, r.updatedAt)) {
        // Defer the drop (a mid-loop splice would shift every later
        // position and corrupt the map). The tombstone-shadow filter right
        // below the loop removes it anyway — just mark it stale so nothing
        // else can update it in the meantime.
        recordPos.delete(`${r.userId}|${r.collection}|${r.key}`)
        dirty = true
        continue
      }
      const local = store.records[li]
      local.value = r.value ?? ''
      local.valueType = r.valueType ?? local.valueType
      local.valueRef = r.valueRef ?? null
      local.telegramMessageId = r.telegramMessageId ?? local.telegramMessageId
      local.updatedAt = r.updatedAt
      dirty = true
    }
  }
  // Local records shadowed by tombstones go even when absent remotely.
  {
    const before = store.records.length
    store.records = store.records.filter(
      (x) => !shadowed(x.userId, 'record', x.collection, x.key, x.updatedAt),
    )
    if (store.records.length !== before) dirty = true
  }
    } // end V7 engine-else branch
  }

  // Logs: append-only union by id. (counter cache invalidated after merge)
  for (const l of asArray<LogEntry>(m.logs)) {
    if (!l || !l.id) continue
    if (store.logs.some((x) => x.id === l.id)) continue
    store.logs.push({
      id: l.id,
      userId: l.userId ?? '',
      action: l.action ?? 'unknown',
      key: l.key ?? null,
      detail: l.detail ?? null,
      source: l.source ?? 'api',
      ip: l.ip ?? null,
      createdAt: l.createdAt ?? new Date().toISOString(),
    })
    logsRestored++
    dirty = true
  }

  // PERF cache hygiene: logs were just merged in — invalidate the lazy
  // per-user log counters (rebuilt on next addLog).
  invalidateLogCounters()

  // Files: add missing (unless tombstoned), overwrite when remote is newer
  // (keeping the higher download counter).
  for (const f of asArray<FileRecord>(m.files)) {
    if (!f || !f.id) continue
    const li = store.files.findIndex((x) => x.id === f.id)
    if (li === -1) {
      if (shadowed(f.userId, 'file', '', f.id, f.updatedAt)) continue
      store.files.push(f)
      filesRestored++
      dirty = true
    } else if (msOf(f.updatedAt) > msOf(store.files[li].updatedAt)) {
      if (shadowed(f.userId, 'file', '', f.id, f.updatedAt)) {
        store.files.splice(li, 1)
        dirty = true
        continue
      }
      const downloads = Math.max(store.files[li].downloads ?? 0, f.downloads ?? 0)
      store.files[li] = { ...f, downloads }
      dirty = true
    }
  }
  {
    const before = store.files.length
    store.files = store.files.filter((x) => !shadowed(x.userId, 'file', '', x.id, x.updatedAt))
    if (store.files.length !== before) dirty = true
  }

  // Share tokens: add missing + revoked-OR.
  for (const t of asArray<ShareTokenRecord>(m.shareTokens)) {
    if (!t || !t.id) continue
    const local = store.shareTokens.find((x) => x.id === t.id)
    if (!local) {
      store.shareTokens.push(t)
      dirty = true
    } else if (t.revoked && !local.revoked) {
      local.revoked = true
      dirty = true
    }
  }

  // Collection names.
  for (const c of asArray<CollectionNameRecord>(m.collectionNames)) {
    if (!c || !c.userId || !c.name) continue
    if (store.collectionNames.some((x) => x.userId === c.userId && x.name === c.name)) continue
    store.collectionNames.push({ userId: c.userId, name: c.name, createdAt: c.createdAt ?? new Date().toISOString() })
    dirty = true
  }

  // Telegram configs.
  for (const tc of asArray<TelegramConfigRecord>(m.telegramConfigs)) {
    if (!tc || !tc.userId) continue
    if (store.telegramConfigs.some((x) => x.userId === tc.userId)) continue
    store.telegramConfigs.push(tc)
    dirty = true
  }

  // Admin keys (only on __system__ manifest): add missing + revoked-OR.
  if (m.userId === SYSTEM_ACCOUNT_ID && Array.isArray(m.adminKeys)) {
    for (const ak of m.adminKeys as AdminKeyRecord[]) {
      if (!ak || !ak.key) continue
      const local = store.adminKeys.find((x) => x.key === ak.key)
      if (!local) {
        store.adminKeys.push({
          id: ak.id ?? ('admin_' + ak.key.slice(-8)),
          key: ak.key,
          label: ak.label ?? 'restored',
          createdAt: ak.createdAt ?? new Date().toISOString(),
          createdBy: ak.createdBy ?? 'restored',
          promotedFromUserId: ak.promotedFromUserId ?? null,
          promotedFromUserEmail: ak.promotedFromUserEmail ?? null,
          revoked: ak.revoked ?? false,
        })
        dirty = true
      } else if (ak.revoked && !local.revoked) {
        local.revoked = true
        dirty = true
      }
    }
  }

  if (dirty) saveToDisk()
  return { users: usersRestored, apiKeys: keysRestored, records: recordsRestored, logs: logsRestored, files: filesRestored }
}

/**
 * Fetch the V4 index (cached after first fetch). Sets v4ModeActive=true if the
 * pinned message is our V4 index. Returns null if not in V4 mode (caller should
 * fall back to the V3 path).
 */
export async function getAccountIndex(): Promise<AccountIndex | null> {
  // TTL'd: an unbounded cache blinds warm instances to new accounts
  // FOREVER (login 401s for users registered after the instance warmed —
  // observed live). 60s keeps non-critical readers cheap yet near-fresh;
  // auth slow-paths bypass the cache entirely (fetchFreshIndex).
  if (accountIndexCache && Date.now() - accountIndexCacheAt < ACCOUNT_INDEX_CACHE_TTL_MS) {
    return accountIndexCache
  }
  const idx = await fetchAccountIndex()
  if (idx) {
    accountIndexCache = idx
    accountIndexCacheAt = Date.now()
    v4ModeActive = true
  }
  return idx
}

// ─── Merge sync (the multi-instance durability fix) ──────────────────────────
//
// THE BUG THIS FIXES: every sync used to upload ONLY the syncing instance's
// local records and pin them as the whole durable truth. With N warm
// serverless instances, each sync ERASED the other instances' keys from
// Telegram (last-pin-wins clobber); when instances recycled minutes later,
// everything not in the final pin was gone forever. Symptoms: parallel
// writes invisible to later reads, total "evaporation" within minutes,
// deletes that don't stick, LIST/GET/export disagreeing.
//
// THE FIX: fetch-merge-pin. Every sync fetches the latest durable manifest,
// merges it with local state (union, latest-updatedAt-wins, tombstones for
// deletes), uploads the MERGED manifest, pins, then verifies the pin.
// Concurrent syncs can still race the pin — the verify step detects a lost
// race and re-merges + re-pins (bounded retries), so no write is silently
// dropped. Merge is idempotent, so duplicate syncs are harmless.

// (msOf / maxIso / mergeTombstoneLists / tombMap / asArray now live in src/lib/v7/merge.ts —
// pure utilities shared with the legacy V6 chat engine without a module cycle.)

// (mergeAccountManifests now lives in src/lib/v7/merge.ts — re-exported above.)

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(() => r(), ms))

/**
 * Backoff sleep with upward jitter (base → 2×base, capped) so concurrent
 * instances racing the same flood cooldown don't retry in lockstep and
 * re-trigger the 429 as a synchronized stampede.
 */
function sleepWithJitter(baseMs: number): Promise<void> {
  const jittered = baseMs * (1 + Math.random())
  return sleepMs(Math.min(jittered, 8000))
}

/**
 * Fetch a FRESH account index (bypass the per-instance cache) with bounded
 * flood retries. Reads are safe to retry. Null-after-retries means either a
 * genuinely fresh system (no index pinned yet → caller proceeds with a blank
 * index) or sustained flood (the subsequent pin then fails honestly, so the
 * write reports durable:false instead of a false ok).
 */
export async function fetchFreshIndex(): Promise<AccountIndex | null> {
  // Normally a SINGLE attempt, fail fast: layered retries multiply
  // worst-case latency into minutes (flood death spiral) — the sync level
  // owns the ONE paced retry. NULL means unreadable (caller fails the
  // attempt); NEVER synthesize an empty index (that would clobber durable
  // state with local-only).
  // ONE blip-retry: transient network aborts (Vercel↔Telegram route
  // trouble, observed live as minutes of "index unreadable" with a healthy
  // pin) must not fail an otherwise-good sync. A single extra READ is
  // flood-safe (reads are Telegram's lenient bucket; writes still fail
  // fast and surface). NOT a loop — exactly one second chance.
  try {
    const first = await fetchAccountIndex()
    if (first) return first
  } catch {
    // Fall through to the blip-retry below.
  }
  // Flood-fast: a live throttle/breaker means the retry cannot help —
  // skip the sleep AND the second call entirely (zero-cost fail).
  if (throttleYieldMs() > 0) return null
  await sleepMs(2000)
  try {
    return await fetchAccountIndex()
  } catch {
    return null
  }
}

/**
 * Fetch the durable base manifest with bounded flood retries (readonly —
 * safe to retry). Null-after-retries aborts the sync (anti-clobber: we
 * never pin a local-only merge over unreadable durable state).
 */
/**
 * Manifest download cache, keyed by Telegram fileId. Downloads (getFile +
 * document fetch) sit in one of Telegram's tightest buckets, and every
 * sync-retry / repair-round / rehydrate-on-miss re-downloads the SAME rev —
 * that self-inflicted download flood was failing syncs even when quiet.
 * Telegram documents are IMMUTABLE, so same fileId = same bytes forever:
 * the TTL only bounds memory, staleness is impossible.
 */
interface CachedManifest {
  manifest: AccountManifest
  at: number
}
const manifestByFileId = new Map<string, CachedManifest>()
const MANIFEST_CACHE_TTL_MS = 5 * 60 * 1000
const MANIFEST_CACHE_MAX = 20
function manifestCacheGet(fileId: string): AccountManifest | null {
  const hit = manifestByFileId.get(fileId)
  if (!hit) return null
  if (Date.now() - hit.at > MANIFEST_CACHE_TTL_MS) {
    manifestByFileId.delete(fileId)
    return null
  }
  return hit.manifest
}
function manifestCacheSet(fileId: string, manifest: AccountManifest): void {
  if (manifestByFileId.size >= MANIFEST_CACHE_MAX) {
    const oldest = manifestByFileId.keys().next()
    if (!oldest.done) manifestByFileId.delete(oldest.value)
  }
  manifestByFileId.set(fileId, { manifest, at: Date.now() })
}
async function fetchBase(fileId: string): Promise<AccountManifest | null> {
  // SINGLE attempt, fail fast (see fetchFreshIndex). Cache first: retries,
  // repairs, and rehydrates routinely re-request the same rev — each cache
  // hit is 2 Telegram file-bucket calls we don't make.
  const hit = manifestCacheGet(fileId)
  if (hit) return hit
  try {
    const m = await fetchAccountManifest(fileId)
    if (m) manifestCacheSet(fileId, m)
    return m
  } catch {
    return null
  }
}

// ─── legacy V6 sync (write path) ──────────────────────────────────────────────
//
// syncAccountManifestToTelegram now routes to the legacy V6 chat engine
// (src/lib/v7/legacy-chat.ts): an immutable sharded base + a tiny per-write delta.
// A durable write uploads ONLY the small delta document (~4 Bot API calls,
// sub-second at ANY account size — 100k-key collections included), instead
// of re-uploading the entire account manifest (V4) with 12-15s cooperative
// pacing windows. Old V4 index entries are migrated transparently on the
// account's first V6 sync; the V4 READ path below remains as the fallback
// for entries not yet migrated. Post-verify convergence (a rival instance
// pinning between our fetch and our edit) is owned by the V6 engine's
// postVerifyCheck — it re-runs the sync from memory, and the pending-op
// log keeps every unconfirmed write until a verified tip proves it durable.

export async function syncAccountManifestToTelegram(
  userId: string,
  opts?: { scheduleRepair?: boolean },
): Promise<AccountIndexEntry | null> {
  // V8 'Fusion' is THE write path: every account (V4/V6/V7 legacy or fresh)
  // migrates to the collection-text-file layout on its first sync — the
  // migration drains the full local state (legacy engine scan ∪ store
  // records), uploads the collection files, and pins the format-8 entry.
  const entry = await syncV8Account(userId, { scheduleRepair: opts?.scheduleRepair })
  // The V8 engine returns a V8-shaped entry; callers only need non-null on
  // success, but the V4-shaped return type is kept for wire compatibility.
  return entry as unknown as AccountIndexEntry | null
}

// ─── Lazy record rehydrate-on-miss (read-your-writes across instances) ───────
//
// Serverless multi-instance reality: a write updates ONLY the instance that
// handled it (in-memory + a debounced account-manifest sync to Telegram).
// A different instance that hydrated an OLDER manifest will miss freshly
// written records on local lookups — surfacing as spurious 404s to API
// clients (e.g. the OnyxAgent workspace-sync reading back chunks it just
// pushed through a different warm instance).
//
// The auth layer only rehydrates when the API KEY itself is missing locally.
// This helper extends the same recovery to RECORD reads: on a record miss,
// pull the latest account manifest from Telegram and let the caller retry.
// A per-account freshness guard keeps a read storm from hammering Telegram —
// during a burst only the first miss per window pays the rehydrate cost.

const accountRehydrateGuard = new Map<string, number>()
const ACCOUNT_REHYDRATE_MIN_INTERVAL_MS = 2000
/**
 * Tighter guard for the FRESH (miss-path) rehydrate: read-your-writes must
 * bypass the 2s window, but polling a genuinely-missing key must not
 * stampede getChat — 750ms caps the fresh path's Telegram rate while still
 * catching writes pinned milliseconds ago.
 */
const ACCOUNT_REHYDRATE_FRESH_MIN_INTERVAL_MS = 750

/** Single-flight flag for background freshness refreshes per account. */
const backgroundFreshInFlight = new Set<string>()

/** In-flight (blocking) rehydrates per account — concurrent callers await the
 * SAME promise (fixes spurious concurrent-miss 404s, see maybeRehydrateAccount). */
const accountRehydrateInFlight = new Map<string, Promise<boolean>>()

/**
 * NON-BLOCKING freshness refresh (the warm GET hit path). Serves the read
 * from memory immediately; the pin check runs detached (micro-cached getChat,
 * 2s guard per account) so a warm hit pays ZERO Telegram RTTs. Cross-instance
 * read-your-writes is preserved by the BLOCKING miss path (maybeRehydrateAccount
 * with fresh:true inside getKeyWithRehydrate) — a local miss still pulls the
 * latest manifest before answering 404.
 *
 * Best-effort: on serverless the detached task may not survive the response —
 * acceptable, the miss path is the correctness net (this only improves
 * staleness windows, never correctness).
 */
export function backgroundFreshenAccount(publicUserId: string): void {
  if (backgroundFreshInFlight.has(publicUserId)) return
  const last = accountRehydrateGuard.get(publicUserId) ?? 0
  if (Date.now() - last < ACCOUNT_REHYDRATE_MIN_INTERVAL_MS) return
  backgroundFreshInFlight.add(publicUserId)
  accountRehydrateGuard.set(publicUserId, Date.now())
  void (async () => {
    try {
      const idx = await fetchAccountIndex(undefined, undefined, undefined, { fresh: false })
      if (!idx) return
      const entry = idx.accounts[publicUserId]
      if (entry && entry.messageId === lastDurableRev.get(publicUserId)) return
      await rehydrateAccountFromTelegram(publicUserId, idx)
    } catch {
      /* best-effort freshness — never surfaces */
    } finally {
      backgroundFreshInFlight.delete(publicUserId)
    }
  })()
}

/**
 * Best-effort guarded rehydrate of ONE account's latest manifest from the
 * durable Telegram mirror. Returns true when a rehydrate actually ran and
 * succeeded (the caller should retry its lookup); false when skipped by the
 * freshness guard, when no manifest exists yet, or when the fetch failed.
 * Never throws.
 *
 * Rev-aware: the pinned rev is compared against the rev this instance last
 * pinned/restored, and the manifest download is skipped when they match
 * (the miss is genuine). This makes the call cheap enough (~1 getChat) to
 * run on EVERY list/export for freshness — not just on empty results.
 *
 * Perf: `opts.fresh` forces a REAL getChat (bypassing both the 2s guard and
 * the pin micro-cache) — used by the read-MISS path where read-your-writes
 * across instances must see a write that was pinned milliseconds ago. The
 * default (fresh:false) serves from the ≤1.5s pin micro-cache: a warm burst
 * of GETs pays ONE getChat per window instead of one per request.
 */
export async function maybeRehydrateAccount(
  publicUserId: string,
  opts?: { fresh?: boolean; force?: boolean },
): Promise<boolean> {
  const fresh = opts?.fresh === true
  // `force` (post-mutation read-your-writes): skip the interval guards so the
  // immediate refetch after a write ALWAYS checks the durable tip. Stampede
  // safety stays intact — in-flight sharing + the getChat single-flight.
  const force = opts?.force === true
  // SINGLE-FLIGHT: concurrent callers (e.g. 10 parallel DELETEs on a cold
  // instance) share ONE in-flight rehydrate instead of being guard-rejected
  // into spurious 404s. Rig proof pre-fix: 10 concurrent deletes of keys that
  // were durably written → 9 × 404 (guard rejected their rehydrate) + 1 × 200.
  const inFlight = accountRehydrateInFlight.get(publicUserId)
  if (inFlight) return inFlight
  const last = accountRehydrateGuard.get(publicUserId) ?? 0
  const now = Date.now()
  // Guards rate-limit STARTING a new rehydrate (sequential polling of a
  // genuinely-missing key must not stampede getChat). A shared in-flight
  // promise above is NOT blocked by them — only new rehydrates are.
  if (!force && fresh && now - last < ACCOUNT_REHYDRATE_FRESH_MIN_INTERVAL_MS) return false
  if (!force && !fresh && now - last < ACCOUNT_REHYDRATE_MIN_INTERVAL_MS) return false
  accountRehydrateGuard.set(publicUserId, now)
  const task = (async () => {
    try {
      const idx = await fetchAccountIndex(undefined, undefined, undefined, { fresh })
      // Unreadable index (flood): fail open to local state WITHOUT calling
      // rehydrate (it would just re-fetch the same unreadable index — a
      // wasted call on every flood read).
      if (!idx) return false
      const entry = idx.accounts[publicUserId]
      if (entry && entry.messageId === lastDurableRev.get(publicUserId)) return false
      const r = await rehydrateAccountFromTelegram(publicUserId, idx)
      return r.attempted && !r.error
    } catch {
      return false
    }
  })()
  accountRehydrateInFlight.set(publicUserId, task)
  try {
    return await task
  } finally {
    accountRehydrateInFlight.delete(publicUserId)
  }
}

/**
 * Fetch + restore ONE account's manifest from Telegram (by userId). Used by the
 * auth layer on a key-miss: instead of pulling the whole-world V3 document, we
 * pull only the affected account's document. Best-effort, never throws.
 *
 * Perf: `idxIn` lets a caller that JUST fetched the index (auth slow path,
 * maybeRehydrate) pass it through — the duplicate getChat + index-doc download
 * per cold request was a measured 300-600ms of pure redundancy.
 */
export async function rehydrateAccountFromTelegram(
  userId: string,
  idxIn?: AccountIndex | null,
): Promise<{
  attempted: boolean
  users: number
  apiKeys: number
  records: number
  logs: number
  files: number
  error?: string
}> {
  // Fresh index (bypass the per-instance cache): rehydrating from a stale
  // cached index would restore an OLD manifest and miss just-written keys.
  // (When the caller passes idxIn, that fetch already happened — reuse it.)
  let idx: AccountIndex | null = idxIn ?? null
  if (!idx) {
    try {
      idx = await fetchAccountIndex()
    } catch {
      idx = null
    }
  }
  if (!idx) return { attempted: false, users: 0, apiKeys: 0, records: 0, logs: 0, files: 0 }
  accountIndexCache = idx
  accountIndexCacheAt = Date.now()
  v4ModeActive = true
  if (!userId) return { attempted: false, users: 0, apiKeys: 0, records: 0, logs: 0, files: 0 }
  const entry = idx.accounts[userId]
  if (!entry) return { attempted: false, users: 0, apiKeys: 0, records: 0, logs: 0, files: 0 }
  try {
    // V8 'Fusion' entry: collections as text files + core doc (engine-backed
    // restore — parallel shard loads, lazy materialization, pending overlay).
    if (isV8Entry(entry)) {
      const r = await rehydrateV8Account(userId, entry)
      if (r.attempted && !r.error && (r.users || r.apiKeys || r.records || r.logs || r.files)) {
        console.log(
          `[store] V8 Fusion rehydrated account ${userId}: +${r.users} user, +${r.apiKeys} keys, ${r.records} records in Fusion engine, +${r.logs} logs, +${r.files} files`,
        )
      }
      return r
    }
    // V7 'Ignis' entry: LSM segments + sync doc (engine-backed restore —
    // bounded RAM, parallel segment loads, ops into the MemTable).
    if (isV7Entry(entry)) {
      const r = await rehydrateIgnisAccount(userId, entry)
      if (r.attempted && !r.error && (r.users || r.apiKeys || r.records || r.logs || r.files)) {
        console.log(
          `[store] V7 Ignis rehydrated account ${userId}: +${r.users} user, +${r.apiKeys} keys, ${r.records} records in LSM engine, +${r.logs} logs, +${r.files} files`,
        )
      }
      return r
    }
    // legacy V6 entry: chunked base + delta, fetched in PARALLEL. When this
    // instance already holds the same base rev, the fast path downloads ONLY
    // the small delta doc — a freshness refresh costs KBs even for 100k-key
    // accounts. (Unmigrated accounts land here until their next write, when
    // the V7 migration folds this state into LSM segments.)
    if (isV6Entry(entry)) {
      const r = await rehydrateLegacyV6Account(userId, entry)
      if (r.attempted && !r.error && (r.users || r.apiKeys || r.records || r.logs || r.files)) {
        console.log(
          `[store] V6 rehydrated account ${userId}: +${r.users} user, +${r.apiKeys} keys, +${r.records} records, +${r.logs} logs, +${r.files} files`,
        )
      }
      return r
    }
    // V4 entry (not yet migrated): single-manifest download path.
    const manifest = await fetchBase(entry.fileId)
    if (!manifest) return { attempted: true, users: 0, apiKeys: 0, records: 0, logs: 0, files: 0, error: 'download failed' }
    const r = restoreAccountManifest(manifest)
    lastDurableRev.set(userId, entry.messageId)
    // Restored bytes == tip bytes: record the content hash so a subsequent
    // sync with unchanged memory short-circuits instead of re-pinning.
    lastPinnedSha.set(userId, manifestContentSha(manifest))
    if (r.users || r.apiKeys || r.records || r.logs || r.files) {
      console.log(`[store] V4 rehydrated account ${userId}: +${r.users} user, +${r.apiKeys} keys, +${r.records} records, +${r.logs} logs, +${r.files} files`)
    }
    return { attempted: true, ...r }
  } catch (err) {
    return { attempted: true, users: 0, apiKeys: 0, records: 0, logs: 0, files: 0, error: (err as Error).message }
  }
}

/**
 * One-time V3 → V4 migration. Reads the legacy full-state pinned document,
 * splits it into one manifest per account (+ one __system__ manifest), uploads
 * each, and pins the V4 index. The V3 document is NOT deleted — it stays in
 * the chat history as a backup.
 *
 * Idempotent: if a V4 index is already pinned, this is a no-op. Safe to call
 * on every cold boot.
 */
export async function migrateV3ToV4(): Promise<{
  migrated: boolean
  accounts: number
  error?: string
}> {
  // Already in V4 mode? Nothing to do.
  if (v4ModeActive || accountIndexCache) {
    return { migrated: false, accounts: accountIndexCache ? Object.keys(accountIndexCache.accounts).length : 0 }
  }
  const existing = await fetchAccountIndex()
  if (existing) {
    accountIndexCache = existing
    accountIndexCacheAt = Date.now()
    v4ModeActive = true
    return { migrated: false, accounts: Object.keys(existing.accounts).length }
  }
  // No V4 index pinned → pull the V3 full-state document and split it.
  const v3Json = await fetchPinnedManifest()
  if (!v3Json) {
    return { migrated: false, accounts: 0 }
  }
  let parsed: ParsedManifest
  try {
    parsed = JSON.parse(v3Json) as ParsedManifest
  } catch (err) {
    return { migrated: false, accounts: 0, error: 'V3 manifest JSON parse failed: ' + (err as Error).message }
  }
  if (!parsed || parsed.cloudkv !== true) {
    return { migrated: false, accounts: 0 }
  }
  // Ensure the local store has everything from V3 first (so buildAccountManifest
  // can serialize per-account from the in-memory store).
  restoreIdentityFromBackup(v3Json)

  // Build the list of accounts to split into: every real user + __system__.
  const accountIds = [
    ...store.users.filter((u) => u.id !== ADMIN_DB_USER_ID).map((u) => u.userId),
    SYSTEM_ACCOUNT_ID,
  ]

  const newIndex: AccountIndex = {
    cloudkv: true,
    kind: 'account-index',
    version: 4,
    exportedAt: new Date().toISOString(),
    accounts: {},
  }
  let migratedCount = 0
  for (const userId of accountIds) {
    const manifest = buildAccountManifest(userId)
    if (!manifest) continue
    const sent = await sendAccountManifest(manifest)
    if (!sent) {
      console.error(`[store] V4 migration: failed to upload manifest for ${userId}`)
      continue
    }
    newIndex.accounts[userId] = {
      userId,
      messageId: sent.messageId,
      fileId: sent.fileId,
      bytes: sent.bytes,
      recordCount: (manifest.records ?? []).length,
      updatedAt: new Date().toISOString(),
    }
    migratedCount++
  }
  if (migratedCount === 0) {
    return { migrated: false, accounts: 0, error: 'no accounts uploaded' }
  }
  const pinned = await pinAccountIndex(newIndex)
  if (!pinned) {
    return { migrated: false, accounts: migratedCount, error: 'index pin failed' }
  }
  accountIndexCache = newIndex
  accountIndexCacheAt = Date.now()
  v4ModeActive = true
  console.log(`[store] V3→V4 migration complete: ${migratedCount} account manifest(s) uploaded, index pinned. V3 document left in chat as backup.`)
  return { migrated: true, accounts: migratedCount }
}

/**
 * Per-account debounced sync. Each account gets its own 1s timer — a burst of
 * writes by user A doesn't delay user B's sync. Falls back to the legacy global
 * full-state sync if not yet in V4 mode (e.g. migration hasn't run).
 */
const accountSyncTimers = new Map<string, ReturnType<typeof setTimeout>>()
// (single-flight sync state — syncActive / syncPending — lives next to
// syncRoundRunner below; the old accountSyncInFlight/accountSyncDirty maps
// were replaced by the coalescing runner.)

/**
 * One-shot V4 probe. `v4ModeActive` starts false on every cold boot / hot
 * reload; WITHOUT this guard the FIRST mutation of an instance would blindly
 * fall back to the legacy V3 full-state push and PIN the V3 document over the
 * V4 account index (flipping the durable format). Probing the index once
 * before deciding eliminates that race.
 */
let v4ProbeOnce: Promise<void> | null = null
function ensureV4Probed(): Promise<void> {
  if (!v4ProbeOnce) {
    v4ProbeOnce = getAccountIndex()
      .then(() => undefined)
      .catch(() => undefined)
  }
  return v4ProbeOnce
}

/**
 * Run one account's V4 sync immediately. If a push is already in flight, the
 * caller's state change is recorded via the dirty set and the in-flight loop
 * re-pushes the LATEST state after the current upload settles — a flush
 * requested mid-flight can never be silently swallowed by the dedupe.
 * Resolves true when the final push pinned durable state, false otherwise.
 */
/**
 * Last sync start/end per account (ms). Lets the after-response flush skip
 * when a full sync already ran entirely AFTER the scheduling write (its data
 * is included) — without this, every API write pays 2-3 full syncs
 * (1 awaited + after-hooks), tripling Telegram traffic into 429 storms.
 */
const lastSyncStartAt = new Map<string, number>()
const lastSyncEndAt = new Map<string, number>()
/**
 * Manifest messageId this instance last pinned (or restored from) per
 * account. Sync fast path: if the fresh index still points at this rev,
 * nobody else wrote since, so the durable base is a subset of local state
 * and the multi-hundred-KB manifest download can be skipped.
 */
const lastDurableRev = new Map<string, number>()
/** Canonical content sha of what this instance last pinned per account. */
const lastPinnedSha = new Map<string, string>()
/** Consecutive debounced-sync failures per account (bounds auto-retries). */
const accountSyncRetries = new Map<string, number>()

/**
 * Sync with a hard global deadline. Layered Telegram waits can stack past
 * two minutes in a full flood; the client long timed out by then and the
 * function is burning lifetime. 45s covers try + paced retry in any
 * survivable flood — past that, fail honestly (durable:false) and let the
 * client retry after the flood clears. Never throws (null on timeout).
 * 20s: transports fail fast (no in-request 429 sleeps), so a healthy sync
 * finishes in ~2-4s; the deadline is purely a backstop now.
 */
function syncWithDeadline(userId: string): Promise<AccountIndexEntry | null> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<AccountIndexEntry | null>((resolve) => {
    timer = setTimeout(() => {
      console.error(`[store] sync deadline (20s) exceeded for ${userId} — failing fast`)
      resolve(null)
    }, 20000)
  })
  return Promise.race([syncAccountManifestToTelegram(userId), timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

// ─── Single-flight sync coalescing (perf overhaul) ───────────────────────────
//
// THE BUG THIS FIXES: flushAccountSync used to RACE concurrent same-instance
// writes — each writer ran its OWN full sync (fetch → upload → pin → verify,
// 5-6 Telegram RTTs each). They all serialized on the index pin lock anyway,
// so N concurrent SETs became N stacked syncs behind one lock: multi-second
// to multi-MINUTE latencies (measured in production: SET p95 ≈ 60s — the
// Vercel function-abort cap, killed mid-pileup), plus a self-inflicted
// Telegram 429 storm (N × doc-upload per burst).
//
// THE FIX: ONE runner per account. Writers mark the account pending and
// await the ACTIVE round; the runner's trailing loop absorbs writes that
// arrive mid-round (bounded rounds). N concurrent SETs → 1-2 sync rounds
// TOTAL — the Telegram call cost of a burst collapses from O(N) to O(1).
//
// V2 COALESCING EXTENSION (sequential awaited writes): a writer arriving
// just after a round COMPLETED (< SYNC_DEFER_WINDOW_MS ago) used to start a
// brand-new full round — so 100 back-to-back awaited SETs cost 100 rounds
// (100 × changed-shard rewrites + pins — the dominant per-op latency at any
// burst pace). Now such a writer arms/rides the DEBOUNCED round: the 1s
// scheduler timer sweeps every write in the window into ONE pin, and the
// writer awaits that round's confirmation. Burst cost drops from O(N) rounds
// to O(N / 1s-window) rounds while each response still confirms a round
// that provably includes its own write (the pending-flag check).

/** Active sync round per account (the single-flight runner promise). */
const syncActive = new Map<string, Promise<boolean>>()
/** Accounts with writes waiting to be included in the current/next round. */
const syncPending = new Set<string>()
const SYNC_MAX_TRAILING_ROUNDS = 6
/** A round that ended within this window makes new flush requests DEFER to
 * the debounced scheduler instead of starting an immediate fresh round. */
const SYNC_DEFER_WINDOW_MS = 500
/** Rounds cheaper than this are NOT worth deferring past (adaptive: fast
 * networks/local Bot API keep immediate rounds; slow cloud rounds defer). */
const SYNC_DEFER_MIN_ROUND_MS = 400

/** Duration of the last completed round per account (end − start). */
const lastSyncDurationMs = new Map<string, number>()

/** Resolvers awaiting the NEXT sync round (notified by the runner's finally). */
const syncWaiters = new Map<string, Set<(ok: boolean) => void>>()

function notifySyncWaiters(userId: string, ok: boolean): void {
  const ws = syncWaiters.get(userId)
  if (!ws || ws.size === 0) return
  syncWaiters.delete(userId)
  for (const w of ws) {
    try {
      w(ok)
    } catch {
      /* a waiter's resolve must never break the runner */
    }
  }
}

/** Await a sync round that STARTS after registration (bounded by maxWaitMs). */
function awaitNextSyncRound(userId: string, maxWaitMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      const ws = syncWaiters.get(userId)
      ws?.delete(finish)
      if (ws && ws.size === 0) syncWaiters.delete(userId)
      resolve(ok)
    }
    let ws = syncWaiters.get(userId)
    if (!ws) {
      ws = new Set()
      syncWaiters.set(userId, ws)
    }
    ws.add(finish)
    const timer = setTimeout(() => finish(false), maxWaitMs)
  })
}

/** (Re)arm the 1s debounced round for an account without disturbing an
 * existing timer. Guarantees a round will start so awaitNextSyncRound can't
 * starve. */
function armDebouncedSync(userId: string): void {
  if (accountSyncTimers.has(userId)) return
  const timer = setTimeout(() => {
    accountSyncTimers.delete(userId)
    void runAccountSyncNow(userId)
  }, 1000)
  accountSyncTimers.set(userId, timer)
}

function syncRoundRunner(userId: string): Promise<boolean> {
  let p!: Promise<boolean>
  p = (async () => {
    let ok = false
    try {
      for (let round = 0; round < SYNC_MAX_TRAILING_ROUNDS; round++) {
        // Sweep the pending flag at round START: any write that exists in
        // memory now is necessarily included in this round's sync doc (the
        // sync uploads the engine's full unsealed-op superset).
        syncPending.delete(userId)
        lastSyncStartAt.set(userId, Date.now())
        try {
          ok = (await syncWithDeadline(userId)) !== null
        } catch (err) {
          console.error(`[store] account sync failed for ${userId}:`, err)
          ok = false
        }
        // No writes arrived mid-round → done. Else: one more round absorbs
        // them (their awaiters ride THIS promise).
        if (!syncPending.has(userId)) break
        perfCount('sync:trailingRound')
      }
      // Failure backstop (warm instances): a delayed re-run. API callers get
      // durable:false and retry idempotently (primary path); this catches
      // debounced-path failures (flood at +1s) without client involvement.
      // Bounded at 3 (fresh budget per new write, reset in scheduleAccountSync).
      if (!ok) {
        const retries = (accountSyncRetries.get(userId) ?? 0) + 1
        accountSyncRetries.set(userId, retries)
        if (retries <= 3) {
          // Throttle-aware backstop: a fixed 15s used to fire right into an
          // open throttle/breaker window (wasting the retry — the sync
          // insta-failed and burned the budget). Delay past the live window
          // when one exists (+1s margin), bounded at 35s so a pathological
          // 120s window can't push recovery out forever.
          const throttleRemaining = throttleYieldMs()
          const delay = Math.min(35_000, Math.max(15_000, throttleRemaining + 1_000))
          setTimeout(() => {
            void runAccountSyncNow(userId)
          }, delay)
        }
      } else {
        accountSyncRetries.delete(userId)
      }
    } finally {
      lastSyncEndAt.set(userId, Date.now())
      lastSyncDurationMs.set(userId, Math.max(0, Date.now() - (lastSyncStartAt.get(userId) ?? Date.now())))
      if (syncActive.get(userId) === p) syncActive.delete(userId)
      // Wake any writers awaiting the NEXT round (deferred-coalescing path):
      // this round completed, so a registered waiter's confirmation is done.
      notifySyncWaiters(userId, ok)
    }
    return ok
  })()
  syncActive.set(userId, p)
  return p
}

/**
 * Await a sync that provably includes MY writes (recorded in memory before
 * entry). Coalesces behind an in-flight round when one exists; starts a new
 * round otherwise. Bounded: a pathological write-forever stream can chain at
 * most a few rounds before we return honestly (the kv gate caps the wait).
 */
const skipDeferRide = new Set<string>()

async function awaitSyncIncludingMine(userId: string): Promise<boolean> {
  for (let round = 0; round < 4; round++) {
    const active = syncActive.get(userId)
    if (!active) {
      // V2 coalescing: a round completed moments ago and our write is still
      // pending → ride the debounced round instead of forcing a fresh one —
      // but ONLY when rounds are expensive (adaptive: a 30ms local Bot API
      // round is cheaper than a 1s defer; a 2s cloud round is not). When we
      // do defer, the debounce timer (armed by the write itself, or re-armed
      // below) starts a round within 1s that sweeps EVERY write in the window
      // into one upload+pin cycle. We still confirm OUR write: if the round
      // somehow didn't sweep it, loop and start our own round (honest).
      const lastEnd = lastSyncEndAt.get(userId) ?? 0
      const lastRoundCost = lastSyncDurationMs.get(userId) ?? 0
      const recentlyEnded = Date.now() - lastEnd < SYNC_DEFER_WINDOW_MS
      const roundsAreExpensive = lastRoundCost >= SYNC_DEFER_MIN_ROUND_MS
      if (recentlyEnded && roundsAreExpensive && syncPending.has(userId) && !skipDeferRide.has(userId)) {
        armDebouncedSync(userId)
        const ok = await awaitNextSyncRound(userId, 2500)
        if (!syncPending.has(userId)) {
          perfCount('sync:deferredRide')
          return ok
        }
        // Not swept (edge: round raced us) → fall through and start ours.
      }
      return syncRoundRunner(userId)
    }
    // Wait for the active round (INCLUDING its trailing rounds — a write
    // that lands mid-round rides the runner's own follow-up).
    const ok = await active
    // Our pending flag survived the round's start-sweep → our writes were
    // NOT in that round; the runner either already picked them up in a
    // trailing round (flag swept → return) or we loop and start one.
    if (!syncPending.has(userId)) return ok
    perfCount('sync:coalescedWait')
  }
  return false
}

function runAccountSyncNow(userId: string): Promise<boolean> {
  syncPending.add(userId)
  const active = syncActive.get(userId)
  if (active) {
    perfCount('sync:coalescedWait')
    return active
  }
  return syncRoundRunner(userId)
}

/**
 * Await any pending (debounced or in-flight) account sync. Resolves true
 * when durable state was pinned. API mutations await this before responding.
 * Single-flight coalesced: concurrent writers share ONE sync round.
 */
export async function flushAccountSync(userId: string): Promise<boolean> {
  const t = accountSyncTimers.get(userId)
  if (t) {
    clearTimeout(t)
    accountSyncTimers.delete(userId)
  }
  syncPending.add(userId)
  try {
    return await awaitSyncIncludingMine(userId)
  } finally {
    // Feed the after-hook skip-guard (see scheduleAccountSync): this flush
    // already synced everything written before it, so post-response hooks
    // from the same write must NOT fire a redundant second sync (wasted
    // Telegram calls + extra pin-race windows on every API write).
    lastSyncEndAt.set(userId, Date.now())
  }
}

/**
 * DURABILITY GATE for non-record mutations (collection create/delete etc.):
 * await the account sync with a bounded deadline (22s — inside the kv.ts
 * 25s class of gates, above the sync's own 20s deadline) so the response
 * reflects the PINNED state, not just local memory. The collection create
 * used to return success in ~300ms with the durable pin still 1s away on a
 * debounce — if the instance froze (serverless), the "created" collection
 * silently vanished. Callers report `durable` honestly; false = retryable.
 */
export async function awaitDurabilityGate(
  userId: string,
  what: string,
  opts?: { budgetMs?: number; strict?: boolean },
): Promise<boolean> {
  // STRICT (file uploads): skip the adaptive deferred-ride coalescing. A
  // file record lives in store.files and rides the CORE doc (not the
  // engine's pending ops) — a debounced round that raced the push could
  // sweep the pending flag while pinning a core built BEFORE the push,
  // answering durable=true without the file in the durable state (the
  // vanishing-upload bug). Strict gates start their own round.
  if (opts?.strict) skipDeferRide.add(userId)
  else skipDeferRide.delete(userId)
  // Budget: how long the caller is willing to WAIT for the durability pin.
  // Default 22s (KV writes — the product's core "a success response means
  // persisted" contract). File uploads pass a SHORT budget (4s): the file
  // bytes are already permanently on Telegram the moment sendDocument
  // returns, so a flood-window on the metadata pin must not stall a 90KB
  // upload for tens of seconds (the old fixed 22s gate + throttle sleeps is
  // exactly what made an upload take 30s). The pin flush continues in the
  // background via the keep-alive guard either way.
  const budgetMs = opts?.budgetMs ?? 22000
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      console.error(`[store] durability gate deadline (${Math.round(budgetMs / 1000)}s) exceeded for ${userId} (${what})`)
      resolve(false)
    }, budgetMs)
  })
  const gate = flushAccountSync(userId).catch((err) => {
    console.error(`[store] durability gate failed for ${userId} (${what}):`, err)
    return false
  })
  try {
    return await Promise.race([gate, timeout])
  } finally {
    if (timer) clearTimeout(timer)
    gate.catch(() => {})
  }
}

export function scheduleAccountSync(userId: string): void {
  // New write = fresh retry budget for the failure backstop below.
  accountSyncRetries.delete(userId)
  // If we're not yet in index mode, probe the pinned account index ONCE
  // before deciding. When NO index exists at all we must NOT fall back to
  // the legacy V3 full-state push anymore: its pin lands ON TOP of the
  // fresh V6 index pin (both are pins of the same message slot) and breaks
  // the V6 verify — the two paths fought each other on every fresh
  // instance (register 503 loops). Instead: split any legacy V3 pin into
  // per-account manifests (migrateV3ToV4 — a no-op without one), then let
  // the V6 sync pin the index natively from local memory.
  if (!v4ModeActive) {
    void (async () => {
      await ensureV4Probed()
      if (v4ModeActive) {
        scheduleAccountSync(userId)
        return
      }
      await migrateV3ToV4().catch(() => null)
      if (v4ModeActive) {
        scheduleAccountSync(userId)
        return
      }
      // Fresh chat (no V3 pin, no index): the V8 Fusion sync's migration
      // path builds + pins the index directly. Subsequent probes then find it.
      await syncV8Account(userId).catch(() => null)
    })()
    return
  }
  const scheduledAt = Date.now()
  const existing = accountSyncTimers.get(userId)
  if (existing) clearTimeout(existing)
  const timer = setTimeout(() => {
    accountSyncTimers.delete(userId)
    void runAccountSyncNow(userId)
  }, 1000)
  accountSyncTimers.set(userId, timer)
  // Serverless freeze guard — flush before this function gets frozen, unless
  // a full sync already ran entirely after this write (skip is safe: same
  // instance memory, so the later sync necessarily included this write).
  keepAliveUntilSyncFlushed(async () => {
    const start = lastSyncStartAt.get(userId) ?? 0
    const end = lastSyncEndAt.get(userId) ?? 0
    if (start > scheduledAt && end > scheduledAt) return true
    await flushAccountSync(userId)
    return true
  })
}

/**
 * Admin helper: list every account's index entry (for the admin panel;
 * V4 / V6 / V7 / V8 shapes, sorted newest-first).
 * Returns null if not yet in V4 mode.
 */
export async function adminListAccountManifests(): Promise<AccountEntry[] | null> {
  const idx = await getAccountIndex()
  if (!idx) return null
  return Object.values(idx.accounts).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
}

/** Whether the store has completed V3→V4 migration (V4 index is pinned). */
export function isV4ModeActive(): boolean {
  return v4ModeActive
}

/**
 * Resolve an internal dbUserId to the public userId (`usr_xxx`) used as the V4
 * account key. Admin-user records map to the `__system__` account. Returns
 * null if the user isn't in the store (caller should fall back to the legacy
 * global sync).
 */
function publicUserIdForDbUser(dbUserId: string): string | null {
  if (dbUserId === ADMIN_DB_USER_ID) return SYSTEM_ACCOUNT_ID
  const u = store.users.find((x) => x.id === dbUserId)
  return u ? u.userId : null
}

/**
 * Schedule a per-account V4 sync for the account that owns `dbUserId`. Falls
 * back to the legacy global full-state sync when not in V4 mode or when the
 * user can't be resolved. This is the drop-in replacement for
 * `scheduleFullStateSync()` at every write site.
 */
function scheduleAccountSyncForDbUser(dbUserId: string): void {
  const pub = publicUserIdForDbUser(dbUserId)
  if (pub) {
    scheduleAccountSync(pub)
  } else {
    // Unknown user (shouldn't happen) — fall back to global sync.
    scheduleFullStateSync()
  }
}

// ─── Record (KV) operations ──────────────────────────────────────────────────

export function findRecord(
  dbUserId: string,
  collection: string,
  key: string,
): RecordEntry | undefined {
  // V7 'Ignis': the account's records live in the LSM engine's memory tiers
  // (hot LRU → MemTable → parsed segments), never in store.records.
  const eng = recordEngineForDb(dbUserId)
  if (eng) return eng.getSync(collection, key) ?? undefined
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
  const eng = recordEngineForDb(dbUserId)
  if (eng) return (await eng.get(collection, key)) ?? undefined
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
  const eng = recordEngineForDb(dbUserId)
  if (eng) {
    const now = new Date().toISOString()
    let count = 0
    for (const item of items) {
      const existing = eng.getSync(item.collection, item.key)
      if (existing?.valueRef?.messageId) {
        void deleteKvMessage(existing.valueRef.messageId)
      }
      if (
        existing &&
        existing.value !== (item.valueRef ? '' : item.value) &&
        !isSystemCollection(item.collection)
      ) {
        pushHistoryRecord(dbUserId, publicUserId, item.collection, item.key, {
          value: existing.value,
          valueType: existing.valueType,
          updatedAt: existing.updatedAt,
        })
      }
      const record: RecordEntry = {
        id: existing?.id ?? cuid(),
        userId: dbUserId,
        collection: item.collection,
        key: item.key,
        value: item.valueRef ? '' : item.value,
        valueType: item.valueType,
        telegramMessageId: existing?.telegramMessageId ?? null,
        valueRef: item.valueRef ?? null,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        expiresAt: item.expiresAt !== undefined ? (item.expiresAt || null) : (existing?.expiresAt ?? null),
        tags: item.tags !== undefined ? (item.tags && item.tags.length > 0 ? item.tags : null) : (existing?.tags ?? null),
      }
      eng.put(record)
      count++
    }
    scheduleAccountSyncForDbUser(dbUserId)
    return count
  }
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
        void deleteKvMessage(existing.valueRef.messageId)
        existing.valueRef = null
      }
      existing.value = item.value
      existing.valueType = item.valueType
      if (item.valueRef) {
        existing.valueRef = item.valueRef
        existing.value = ''
      }
      existing.updatedAt = now
      if (publicUserId) noteLegacyV6RecordSet(publicUserId, existing)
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
      if (publicUserId) noteLegacyV6RecordSet(publicUserId, record)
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
  const eng = recordEngineForDb(dbUserId)
  if (eng) {
    const now = new Date().toISOString()
    const existing = eng.getSync(opts.collection, opts.key)
    if (existing?.valueRef?.messageId) {
      void deleteKvMessage(existing.valueRef.messageId, opts.chatId, opts.botToken, opts.botApiBaseUrl)
    }
    // V3: version history — capture the superseded value BEFORE the put
    // (identical values and system collections never version).
    if (existing && existing.value !== opts.value && !isSystemCollection(opts.collection)) {
      pushHistoryRecord(dbUserId, publicUserId, opts.collection, opts.key, {
        value: existing.value,
        valueType: existing.valueType,
        updatedAt: existing.updatedAt,
      })
    }
    const record: RecordEntry = {
      id: existing?.id ?? cuid(),
      userId: dbUserId,
      collection: opts.collection,
      key: opts.key,
      value: opts.value,
      valueType: opts.valueType,
      telegramMessageId: existing?.telegramMessageId ?? null,
      valueRef: existing?.valueRef ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      // V3 TTL/tags: undefined = PRESERVE on update (updates of the value
      // must not wipe metadata); null/'' = clear; string = set.
      expiresAt: opts.expiresAt !== undefined ? (opts.expiresAt || null) : (existing?.expiresAt ?? null),
      tags: opts.tags !== undefined ? (opts.tags && opts.tags.length > 0 ? opts.tags : null) : (existing?.tags ?? null),
    }
    eng.put(record)
    if (!opts.nosync) scheduleAccountSyncForDbUser(dbUserId)
    return { record, created: !existing }
  }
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
      void deleteKvMessage(existing.valueRef.messageId, chatId, botToken, botApiBaseUrl)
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
    if (publicUserId) noteLegacyV6RecordSet(publicUserId, existing)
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
  if (publicUserId) noteLegacyV6RecordSet(publicUserId, record)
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

/**
 * Offload a record's value to its own Telegram document when it exceeds
 * LARGE_VALUE_THRESHOLD_BYTES. Awaited by API writes BEFORE the manifest
 * sync, so the manifest (which carries only the tiny ref) stays small and
 * the value is confirmed durable. No-op for small/missing/already-ref
 * records. Never throws (failure just leaves the value inline — the
 * manifest upload may then fail on size, which the sync reports).
 */
export async function offloadLargeRecordValue(
  dbUserId: string,
  collection: string,
  key: string,
  chatId?: string,
  botToken?: string,
  botApiBaseUrl?: string,
): Promise<void> {
  try {
    // Offload is an optimization (keeps manifests small), not a requirement
    // (inline values ride the manifest fine). Never burn upload calls into a
    // live throttle — skip and let the value stay inline this round.
    if (throttleYieldMs() > 0) return
    const eng = recordEngineForDb(dbUserId)
    if (eng) {
      // V7: the engine returns record COPIES — re-put the mutated record so
      // the MemTable + sync-doc ops carry the valueRef.
      const rec = eng.getSync(collection, key)
      if (!rec || rec.valueRef?.fileId) return
      if (Buffer.byteLength(rec.value || '', 'utf-8') <= LARGE_VALUE_THRESHOLD_BYTES) return
      const sent = await sendLargeValueDocument(rec.value, `${collection}/${key}`, chatId, botToken, botApiBaseUrl)
      if (!sent) {
        console.error(`[store] large-value offload failed for ${collection}/${key}`)
        return
      }
      rec.valueRef = { fileId: sent.fileId, messageId: sent.messageId, bytes: sent.bytes }
      rec.value = ''
      rec.updatedAt = new Date().toISOString()
      eng.put(rec)
      return
    }
    const rec = findRecord(dbUserId, collection, key)
    if (!rec || rec.valueRef?.fileId) return
    if (Buffer.byteLength(rec.value || '', 'utf-8') <= LARGE_VALUE_THRESHOLD_BYTES) return
    const sent = await sendLargeValueDocument(rec.value, `${collection}/${key}`, chatId, botToken, botApiBaseUrl)
    if (!sent) {
      console.error(`[store] large-value offload failed for ${collection}/${key}`)
      return
    }
    rec.valueRef = { fileId: sent.fileId, messageId: sent.messageId, bytes: sent.bytes }
    rec.value = ''
    rec.updatedAt = new Date().toISOString()
    saveToDisk()
  } catch (err) {
    console.error(`[store] large-value offload error for ${collection}/${key}:`, err)
  }
}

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
  const eng = recordEngineForDb(dbUserId)
  if (eng) {
    const existing = eng.getSync(collection, key)
    if (!existing) return null
    eng.tombstone(collection, key)
    scheduleAccountSyncForDbUser(dbUserId)
    if (existing.telegramMessageId) {
      void deleteKvMessage(existing.telegramMessageId, chatId, botToken, botApiBaseUrl)
    }
    if (existing.valueRef?.messageId) {
      void deleteKvMessage(existing.valueRef.messageId, chatId, botToken, botApiBaseUrl)
    }
    return existing
  }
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
  const pub = publicUserIdForDbUser(dbUserId)
  if (pub) noteLegacyV6RecordDelete(pub, collection, key)
  scheduleAccountSyncForDbUser(dbUserId)
  if (removed.telegramMessageId) {
    void deleteKvMessage(removed.telegramMessageId, chatId, botToken, botApiBaseUrl)
  }
  if (removed.valueRef?.messageId) {
    void deleteKvMessage(removed.valueRef.messageId, chatId, botToken, botApiBaseUrl)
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
  const eng = recordEngineForDb(dbUserId)
  if (eng) {
    return eng
      .scanSync(collection)
      .map((r) => (r.userId === dbUserId ? r : { ...r, userId: dbUserId }))
      .sort((a, b) => (a.key < b.key ? -1 : 1))
  }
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
  const eng = recordEngineForDb(dbUserId)
  if (eng) {
    return (await eng.scan(collection)).sort((a, b) => (a.key < b.key ? -1 : 1))
  }
  return listRecords(dbUserId, collection)
}

export function countRecords(dbUserId: string): number {
  // V7 'Ignis': O(1) — per-collection counters maintained incrementally by
  // the engine (the old path was an O(n) filter per call).
  const eng = recordEngineForDb(dbUserId)
  if (eng) return eng.recordCount()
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
  const eng = recordEngineForDb(dbUserId)
  if (eng) {
    const createdView = eng.collectionCreatedView()
    for (const [name, count] of Object.entries(eng.collectionCountsView())) {
      byName.set(name, { records: count, createdAt: createdView[name] ?? new Date(0).toISOString() })
    }
  } else {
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
  const existsInEngine = (() => {
    const eng = recordEngineForDb(dbUserId)
    return eng ? trimmed in eng.collectionCountsView() : false
  })()
  if (existsExplicit || existsDerived || existsInEngine) return { ok: true, existed: true }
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
  const eng = recordEngineForDb(dbUserId)
  if (eng) {
    for (const name of Object.keys(eng.collectionCountsView())) names.add(name)
  } else {
    for (const r of store.records) if (r.userId === dbUserId) names.add(r.collection)
  }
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
  const eng = recordEngineForDb(dbUserId)
  if (eng) {
    const existsInEngine = name in eng.collectionCountsView()
    const existsInNames = store.collectionNames.some(
      (c) => c.userId === dbUserId && c.name === name,
    )
    if (!existsInEngine && !existsInNames) return null
    const removed = eng.collectionCountsView()[name] ?? 0
    // Best-effort large-value cleanup for materialized records only.
    for (const r of eng.scanSync(name)) {
      if (r.telegramMessageId) void deleteKvMessage(r.telegramMessageId, chatId, botToken, botApiBaseUrl)
      if (r.valueRef?.messageId) void deleteKvMessage(r.valueRef.messageId, chatId, botToken, botApiBaseUrl)
    }
    eng.dropCollection(name)
    removeCollectionName(dbUserId, name)
    saveToDisk()
    scheduleAccountSyncForDbUser(dbUserId)
    return removed
  }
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
  const pub = publicUserIdForDbUser(dbUserId)
  for (const r of toRemove) {
    if (r.telegramMessageId) void deleteKvMessage(r.telegramMessageId, chatId, botToken, botApiBaseUrl)
    if (r.valueRef?.messageId) void deleteKvMessage(r.valueRef.messageId, chatId, botToken, botApiBaseUrl)
    addTombstone(dbUserId, 'record', name, r.key)
    // legacy V6: pending del op per key (rides the next delta upload).
    if (pub) noteLegacyV6RecordDelete(pub, name, r.key)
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
  const eng = recordEngineForDb(dbUserId)
  const userRecords = eng ? null : store.records.filter((r) => r.userId === dbUserId)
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

  if (eng) {
    const engineStats = eng.stats()
    return {
      records: engineStats.recordCount,
      collections: engineStats.collectionCount,
      apiKeys: userApiKeys.length,
      logs: userLogs.length,
      storageBytes: engineStats.sstableTotalBytes + engineStats.memtableBytes,
      files: fileStats.count,
      fileBytes: fileStats.bytes,
      activityByDay,
      activityByAction,
    }
  }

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
  const eng = recordEngineForDb(dbUserId)
  const userRecords = eng ? eng.scanSync() : store.records.filter((r) => r.userId === dbUserId)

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

/**
 * Get the Telegram config for a user. Returns the custom chat ID + label if
 * the user has set one, otherwise null (caller falls back to env default).
 */
export function getTelegramConfig(dbUserId: string): TelegramConfigRecord | null {
  if (!store.telegramConfigs) {
    store.telegramConfigs = []
    saveToDisk()
  }
  return store.telegramConfigs.find((c) => c.userId === dbUserId) ?? null
}

/**
 * Resolve the effective chat ID for a user: custom config if set, else env.
 * Returns '' if neither is configured.
 */
export function resolveChatId(dbUserId: string): string {
  const custom = getTelegramConfig(dbUserId)
  if (custom && custom.chatId.trim()) return custom.chatId.trim()
  return process.env.TELEGRAM_CHAT_ID || ''
}

/**
 * Resolve the effective bot token for a user: custom config if set, else env.
 * Returns '' if neither is configured.
 */
export function resolveBotToken(dbUserId: string): string {
  const custom = getTelegramConfig(dbUserId)
  if (custom && custom.botToken && custom.botToken.trim()) return custom.botToken.trim()
  return process.env.TELEGRAM_BOT_TOKEN || ''
}

/**
 * Whether a user has a FULL custom Telegram config — i.e. BOTH a custom chat
 * ID AND a custom bot token. Only a full custom config routes storage to the
 * user's own bot/chat; a partial config (chatId only, or token only) would mix
 * bots and chats and fail, so we treat it as "not set up" and fall back to the
 * server-side (env) Telegram storage automatically.
 */
export function hasCustomTelegramConfig(dbUserId: string): boolean {
  const c = getTelegramConfig(dbUserId)
  return Boolean(c && c.chatId.trim() && c.botToken && c.botToken.trim())
}

/**
 * Resolve the storage mode for a NEW upload:
 * - `'custom'` if the user has a full custom config (chatId + botToken).
 * - `'server'` otherwise — the operator's env Telegram bot is used.
 *
 * This is the "uploading to server-sided telegram storage automatically when
 * custom not set up" rule.
 */
export function resolveStorageMode(dbUserId: string): 'server' | 'custom' {
  return hasCustomTelegramConfig(dbUserId) ? 'custom' : 'server'
}

/**
 * Resolve the effective Bot API base URL for a user: custom config → env → '' (cloud default).
 * Returns '' when the cloud api.telegram.org is in use.
 */
export function resolveBotApiBaseUrl(dbUserId: string): string {
  const custom = getTelegramConfig(dbUserId)
  if (custom && custom.botApiBaseUrl && custom.botApiBaseUrl.trim()) return custom.botApiBaseUrl.trim()
  return process.env.TELEGRAM_BOT_API_URL || ''
}

/**
 * Resolve the Bot API base URL for an EXISTING file based on its stored
 * `botApiBaseUrl` (captured at upload time). Falls back to the user's current
 * config or env for legacy files uploaded before this field existed.
 */
export function resolveFileBotApiBaseUrl(file: FileRecord): string {
  // Prefer the URL stored on the file record (captured at upload time).
  if (file.botApiBaseUrl && file.botApiBaseUrl.trim()) return file.botApiBaseUrl.trim()
  // Legacy files (uploaded before this field existed) — infer from the user's
  // current config or env. This is best-effort: if the user had a local server
  // at upload time but removed it since, we can't know the original URL. The
  // file_id would be unresolvable in that case regardless.
  if (file.storageMode === 'custom') {
    const custom = getTelegramConfig(file.userId)
    if (custom && custom.botApiBaseUrl && custom.botApiBaseUrl.trim()) return custom.botApiBaseUrl.trim()
  }
  return process.env.TELEGRAM_BOT_API_URL || ''
}

/**
 * Resolve the chat ID for an EXISTING file based on its `storageMode` — NOT the
 * user's current config (which may have changed since upload). Files uploaded to
 * the server bot stay on the server bot; files uploaded to a custom bot stay on
 * that custom bot's chat (as long as the user still has a custom config; if
 * they removed it, the file is orphaned and we fall back to env to at least try
 * the delete).
 */
export function resolveFileChatId(file: FileRecord): string {
  if (file.storageMode === 'custom') {
    const custom = getTelegramConfig(file.userId)
    if (custom && custom.chatId.trim()) return custom.chatId.trim()
  }
  return process.env.TELEGRAM_CHAT_ID || ''
}

/**
 * Resolve the bot token for an EXISTING file based on its `storageMode`. A
 * Telegram file_id is bot-specific — it can ONLY be resolved by the bot that
 * originally received the document. So we MUST use the same bot that uploaded
 * the file, even if the user later configures a custom bot.
 */
export function resolveFileBotToken(file: FileRecord): string {
  if (file.storageMode === 'custom') {
    const custom = getTelegramConfig(file.userId)
    if (custom && custom.botToken && custom.botToken.trim()) return custom.botToken.trim()
  }
  return process.env.TELEGRAM_BOT_TOKEN || ''
}

/** Set or update the per-user Telegram chat ID, bot token, and/or local Bot API server URL. */
export function setTelegramConfig(
  dbUserId: string,
  chatId: string,
  label?: string | null,
  botToken?: string | null,
  botApiBaseUrl?: string | null,
): TelegramConfigRecord {
  const trimmed = chatId.trim()
  const trimmedToken = botToken?.trim() || null
  const trimmedUrl = botApiBaseUrl?.trim() || null
  const existing = store.telegramConfigs.find((c) => c.userId === dbUserId)
  const now = new Date().toISOString()
  let record: TelegramConfigRecord
  if (existing) {
    existing.chatId = trimmed
    existing.label = label ?? existing.label
    // Only overwrite the bot token if a new value is explicitly provided.
    // botToken === undefined means "don't touch the token"; botToken === null means "clear it".
    if (botToken !== undefined) {
      existing.botToken = trimmedToken
      existing.hasCustomBotToken = !!trimmedToken
    }
    // Same semantics for botApiBaseUrl: undefined = preserve, null = clear, string = set.
    if (botApiBaseUrl !== undefined) {
      existing.botApiBaseUrl = trimmedUrl
    }
    existing.updatedAt = now
    saveToDisk()
    record = existing
  } else {
    record = {
      userId: dbUserId,
      chatId: trimmed,
      label: label ?? null,
      botToken: trimmedToken,
      hasCustomBotToken: !!trimmedToken,
      botApiBaseUrl: trimmedUrl,
      updatedAt: now,
    }
    store.telegramConfigs.push(record)
    saveToDisk()
  }
  // V4: persist this account's manifest (now includes the updated telegramConfig).
  scheduleAccountSyncForDbUser(dbUserId)
  // Now that the user has a custom chat (+ optionally their own bot token),
  // push a per-user manifest to their chat so they can recover keys later.
  // Fire-and-forget — syncUserIdentityToTelegram is a no-op when the user
  // doesn't have BOTH a chat id and a custom bot token.
  void syncUserIdentityToTelegram(dbUserId)
  return record
}

/** Clear just the custom bot token (keep the chat ID). */
export function clearBotToken(dbUserId: string): boolean {
  const existing = store.telegramConfigs.find((c) => c.userId === dbUserId)
  if (!existing || !existing.hasCustomBotToken) return false
  existing.botToken = null
  existing.hasCustomBotToken = false
  existing.updatedAt = new Date().toISOString()
  saveToDisk()
  return true
}

/** Clear the per-user Telegram chat ID (revert to env default). */
export function clearTelegramConfig(dbUserId: string): boolean {
  const idx = store.telegramConfigs.findIndex((c) => c.userId === dbUserId)
  if (idx === -1) return false
  store.telegramConfigs.splice(idx, 1)
  saveToDisk()
  return true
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
  return 'st_' + crypto.randomBytes(24).toString('base64url').slice(0, 32)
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

/**
 * COLD-INSTANCE RECOVERY (the multi-instance 404 bug): when a token hash is
 * unknown locally, the owning account may simply live on another instance's
 * manifest. ONE bounded hunt: fetch the account index fresh, rehydrate the
 * accounts we don't know locally (≤ 12 — solo-dev scale), re-check after
 * each. A 60s negative cache per token prevents abuse-driven repeat hunts.
 */
async function huntShareToken(tokenHash: string): Promise<ShareTokenRecord | null> {
  const lastHunt = shareHuntNegative.get(tokenHash) ?? 0
  if (Date.now() - lastHunt < 60_000) return null
  shareHuntNegative.set(tokenHash, Date.now())
  try {
    const idx = await fetchAccountIndex(undefined, undefined, undefined, {
      fresh: true,
    }).catch(() => null)
    if (!idx) return null
    const known = new Set(store.users.map((u) => u.userId))
    const unknown = Object.keys(idx.accounts || {}).filter((id) => !known.has(id))
    for (const id of unknown.slice(0, 12)) {
      await rehydrateAccountFromTelegram(id, idx).catch(() => null)
      ensureShareTokenIndex()
      const hit = shareTokenIndex.get(tokenHash)
      if (hit) return hit
    }
  } catch {
    /* best-effort hunt */
  }
  return null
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
  return 'f_' + crypto.randomBytes(14).toString('hex').slice(0, 28)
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
  return store.files.find((f) => f.id === id && f.userId === dbUserId)
}

// ─── Cross-instance convergence for FILE operations ─────────────────────────
//
// The KV layer has read-your-writes via maybeRehydrateAccount (a local miss
// blocks on a FRESH manifest pull before answering 404). Files need the exact
// same net: on serverless, the DELETE for a file created seconds ago can land
// on a DIFFERENT instance whose in-memory `store.files` never saw the record
// → "File not found" 404 while the file persists forever. That WAS the
// "delete/GET is errored but the thing stays visible" bug class.

/** Find-with-rehydrate by internal id: local hit → serve; miss → FRESH
 * rehydrate (forced — mutations deserve the real durable tip, not the
 * micro-cache) → retry → one bounded second pass for cold-boot races. */
export async function findFileByIdWithRehydrate(
  dbUserId: string,
  publicUserId: string,
  id: string,
): Promise<FileRecord | undefined> {
  const local = findFileById(dbUserId, id)
  if (local) return local
  const rehydrated = await maybeRehydrateAccount(publicUserId, { fresh: true, force: true }).catch(() => false)
  if (rehydrated) {
    const retry = findFileById(dbUserId, id)
    if (retry) return retry
  }
  // Cold-boot hydration race: the engine may still be restoring segments
  // when the first lookup ran. One short beat + final check.
  await new Promise((r) => setTimeout(r, 350))
  return findFileById(dbUserId, id)
}

/** Delete-with-rehydrate: the delete only counts when the record is actually
 * removed from the converged view. Returns the removed record or null. */
export async function deleteFileRecordWithRehydrate(
  dbUserId: string,
  publicUserId: string,
  id: string,
): Promise<FileRecord | null> {
  let removed = deleteFileRecord(dbUserId, id)
  if (removed) return removed
  const rehydrated = await maybeRehydrateAccount(publicUserId, { fresh: true, force: true }).catch(() => false)
  if (rehydrated) {
    removed = deleteFileRecord(dbUserId, id)
    if (removed) return removed
  }
  await new Promise((r) => setTimeout(r, 350))
  return deleteFileRecord(dbUserId, id)
}

/**
 * Best-effort convergence of EVERY account (bounded, ~50 manifests): pull the
 * fresh account index and rehydrate only the accounts whose pinned manifest
 * rev moved vs. what this instance already holds. Used by cross-account
 * lookups (admin file routes, public /f/<fileId> misses) where a record
 * written seconds ago on another instance must resolve here too.
 *
 * Returns true when at least one account was actually rehydrated.
 */
export async function rehydrateAllAccountsBestEffort(): Promise<boolean> {
  let any = false
  try {
    const idx = await fetchAccountIndex(undefined, undefined, undefined, { fresh: true })
    if (!idx) return false
    let budget = 50
    for (const entry of Object.values(idx.accounts)) {
      if (budget-- <= 0) break
      const pubId = entry.userId
      if (entry.messageId && entry.messageId === lastDurableRev.get(pubId)) continue
      const r = await rehydrateAccountFromTelegram(pubId, idx).catch(() => null)
      if (r && r.attempted && !r.error) any = true
    }
  } catch {
    /* best-effort */
  }
  return any
}

/**
 * Find-with-rehydrate by PUBLIC file id (the /f/<fileId> proxy route — no
 * authenticated user context available). On a miss, converge all accounts
 * (bounded) before giving up — the permanent link of a file uploaded seconds
 * ago must not 404 on a cold instance while the manifest converges.
 */
export async function findFileByPublicIdFresh(fileId: string): Promise<FileRecord | undefined> {
  const local = findFileByPublicId(fileId)
  if (local) return local
  await rehydrateAllAccountsBestEffort()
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
  const chatId = resolveFileChatId(removed)
  const botToken = resolveFileBotToken(removed)
  const botApiBaseUrl = resolveFileBotApiBaseUrl(removed)
  const deletedMessageIds = new Set<number>()
  if (removed.telegramMessageId) {
    deletedMessageIds.add(removed.telegramMessageId)
    void deleteFileMessage(removed.telegramMessageId, chatId, botToken, botApiBaseUrl)
  }
  if (Array.isArray(removed.parts)) {
    for (const part of removed.parts) {
      if (part.messageId && !deletedMessageIds.has(part.messageId)) {
        deletedMessageIds.add(part.messageId)
        void deleteFileMessage(part.messageId, chatId, botToken, botApiBaseUrl)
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

/**
 * Upload a file to the user's effective Telegram chat and persist a FileRecord.
 * This is the single entry point used by both the dashboard and the REST API.
 * ALL file extensions are accepted (the OS / Telegram decide what's storable).
 */
export async function uploadFile(
  dbUserId: string,
  payload: {
    file: Blob
    fileName: string
    mimeType: string
    size: number
    label?: string | null
    isPublic?: boolean
    bucket?: string | null
  },
): Promise<{ record: FileRecord } | { error: string }> {
  if (payload.size <= 0) return { error: 'File is empty.' }
  // ─── Storage routing: the "server-sided telegram storage automatically when
  // custom not set up" rule. ────────────────────────────────────────────────
  //
  // - If the user has a FULL custom config (both chatId AND botToken), we use
  //   THEIR own Telegram bot + chat → `storageMode = 'custom'`.
  // - Otherwise (no custom config, OR a partial one that can't work), we fall
  //   back to the operator's env-configured Telegram bot + chat →
  //   `storageMode = 'server'`. This is the automatic default.
  //
  // We never mix a custom chatId with the env bot token (or vice-versa) — that
  // would always fail because the env bot isn't a member of the user's chat.
  const storageMode = resolveStorageMode(dbUserId)
  let chatId: string
  let botToken: string
  let botApiBaseUrl: string
  if (storageMode === 'custom') {
    const custom = getTelegramConfig(dbUserId)!
    chatId = custom.chatId.trim()
    botToken = custom.botToken!.trim()
    botApiBaseUrl = custom.botApiBaseUrl?.trim() || ''
  } else {
    chatId = process.env.TELEGRAM_CHAT_ID || ''
    botToken = process.env.TELEGRAM_BOT_TOKEN || ''
    botApiBaseUrl = process.env.TELEGRAM_BOT_API_URL || ''
  }
  if (!chatId || !botToken) {
    return {
      error:
        storageMode === 'custom'
          ? 'Your custom Telegram configuration is incomplete — set BOTH a Chat ID and a Bot Token in Settings, or clear them to use the server-side storage automatically.'
          : 'Telegram storage is not available. The server operator has not configured the server-side Telegram bot, and you have not set up a custom Bot Token + Chat ID in Settings.',
    }
  }
  // ─── Storage strategy: single document OR automatic multi-part chunking ──
  // Cloud Bot API caps getFile downloads at 20 MB (and uploads at 50 MB);
  // a local Bot API server caps at 2 GB. Any file larger than the safe
  // single-document ceiling (16 MiB on cloud, 2 GB on local Bot API) is
  // transparently sliced into 4 MiB Telegram chunk documents so ANY file size
  // stores and downloads cleanly with zero 413 limits.
  const singlePartCeiling = botApiBaseUrl ? LOCAL_BOT_API_LIMIT_BYTES : 16 * 1024 * 1024
  if (payload.size > singlePartCeiling) {
    const autoChunkSize = 4 * 1024 * 1024
    const chunkCount = Math.ceil(payload.size / autoChunkSize)
    const uploadedParts: FilePartRef[] = []
    const batchId = crypto.randomUUID()
    for (let i = 0; i < chunkCount; i++) {
      const start = i * autoChunkSize
      const end = Math.min(start + autoChunkSize, payload.size)
      const slice = payload.file.slice(start, end)
      let sentChunk = await sendDocumentFile(
        {
          file: slice,
          fileName: `${batchId}.part${String(i).padStart(6, '0')}`,
          mimeType: 'application/octet-stream',
          caption: `onyxbase-part|${dbUserId}|${i + 1}/${chunkCount}|${payload.fileName.slice(0, 80)}`,
        },
        chatId,
        botToken,
        botApiBaseUrl,
      )
      if (!sentChunk.ok && /429|too many requests|flood|timeout|network/i.test(sentChunk.error)) {
        await new Promise((r) => setTimeout(r, 2000))
        sentChunk = await sendDocumentFile(
          {
            file: slice,
            fileName: `${batchId}.part${String(i).padStart(6, '0')}`,
            mimeType: 'application/octet-stream',
            caption: `onyxbase-part|${dbUserId}|${i + 1}/${chunkCount}|${payload.fileName.slice(0, 80)}`,
          },
          chatId,
          botToken,
          botApiBaseUrl,
        )
      }
      if (!sentChunk.ok) {
        for (const p of uploadedParts) {
          if (p.messageId) void deleteFileMessage(p.messageId, chatId, botToken, botApiBaseUrl)
        }
        return { error: sentChunk.error }
      }
      uploadedParts.push({
        index: i,
        fileId: sentChunk.document.fileId,
        messageId: sentChunk.document.messageId,
        bytes: end - start,
        storageMode,
        botApiBaseUrl: botApiBaseUrl || null,
      })
    }
    const first = uploadedParts[0]
    const record = createFileRecord(dbUserId, {
      sent: {
        messageId: first?.messageId ?? 0,
        fileId: first?.fileId ?? '',
        fileUniqueId: first?.fileId ?? '',
        fileName: payload.fileName,
        mimeType: payload.mimeType,
        fileSize: payload.size,
      },
      fileName: payload.fileName,
      mimeType: payload.mimeType,
      size: payload.size,
      label: payload.label,
      isPublic: payload.isPublic,
      storageMode,
      botApiBaseUrl,
      bucket: payload.bucket ?? null,
      parts: uploadedParts,
      chunkSize: autoChunkSize,
    })
    return { record }
  }

  const sent = await sendDocumentFile(
    {
      file: payload.file,
      fileName: payload.fileName,
      mimeType: payload.mimeType,
      caption: payload.label ? payload.label.slice(0, 200) : undefined,
    },
    chatId,
    botToken,
    botApiBaseUrl,
  )
  if (!sent.ok) {
    // Surface the ACTUAL Telegram error (e.g. "Unauthorized", "chat not found")
    // — NOT a misleading "50 MB limit" guess.
    return { error: sent.error }
  }
  const record = createFileRecord(dbUserId, {
    sent: sent.document,
    fileName: payload.fileName,
    mimeType: payload.mimeType,
    size: payload.size,
    label: payload.label,
    isPublic: payload.isPublic,
    storageMode,
    botApiBaseUrl,
    bucket: payload.bucket ?? null,
  })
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

// ─── Admin operations ────────────────────────────────────────────────────────

/** Ensure the virtual admin user exists (so admin can use the regular app). */
function ensureAdminUser(): UserRecord {
  let admin = store.users.find((u) => u.id === ADMIN_DB_USER_ID)
  if (!admin) {
    admin = {
      id: ADMIN_DB_USER_ID,
      userId: ADMIN_PUBLIC_USER_ID,
      name: 'Administrator',
      email: null,
      passwordHash: null,
      plan: 'admin',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    store.users.push(admin)
    saveToDisk()
  }
  return admin
}

/**
 * Seed the bootstrap admin key (idempotent).
 *
 * SECURITY: Skipped entirely when the operator has not set
 * `BOOTSTRAP_ADMIN_KEY` in `.env` — we never want an empty-string admin key
 * sitting in the store. The admin app will simply show "no admin key
 * configured" until the operator adds one.
 */
function seedBootstrapAdminKey() {
  if (!BOOTSTRAP_ADMIN_KEY_CONFIGURED) return
  if (!store.adminKeys.some((k) => k.key === BOOTSTRAP_ADMIN_KEY)) {
    store.adminKeys.push({
      id: 'admin_bootstrap',
      key: BOOTSTRAP_ADMIN_KEY,
      label: 'Bootstrap Admin',
      createdAt: new Date().toISOString(),
      createdBy: 'bootstrap',
      promotedFromUserId: null,
      promotedFromUserEmail: null,
      revoked: false,
    })
    saveToDisk()
  }
}

/** Look up an admin key by its full token string. Returns null if not found / revoked. */
export function findAdminKey(key: string): AdminKeyRecord | null {
  const adminKey = store.adminKeys.find((k) => k.key === key && !k.revoked)
  return adminKey ?? null
}

/**
 * Check whether a token string is an admin key (starts with `onyxbase_`).
 *
 * NOTE: This is a SYNTACTIC check only — it returns true for tokens that
 * follow the admin key naming convention. A kv_live_* key that has been
 * granted admin privileges via `ADMIN_API_KEYS` will NOT be picked up by
 * this check; the regular-key path in `authenticate()` handles that case
 * by looking the key up in `store.adminKeys` directly.
 */
export function isAdminKey(token: string): boolean {
  return token.startsWith('onyxbase_')
}

/**
 * Seed any operator-configured "external admin" keys (kv_live_* keys that
 * should ALSO grant admin privileges) into the adminKeys array.
 *
 * Source: `process.env.ADMIN_API_KEYS` — a comma-separated list of kv_live_*
 * keys. Set this when you want a regular user's existing API key to also
 * act as an admin key (instead of minting a separate onyxbase_* key).
 *
 * Idempotent: runs on every cold boot, only inserts keys not already present.
 * Synced to Telegram via the __system__ account manifest, so the grant
 * survives full local-store wipes.
 */
function seedExternalAdminKeys() {
  const raw = process.env.ADMIN_API_KEYS || ''
  const keys = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (keys.length === 0) return
  let changed = false
  for (const k of keys) {
    if (store.adminKeys.some((x) => x.key === k)) continue
    store.adminKeys.push({
      id: cuid(),
      key: k,
      label: 'External admin (via ADMIN_API_KEYS)',
      createdAt: new Date().toISOString(),
      createdBy: 'env',
      promotedFromUserId: null,
      promotedFromUserEmail: null,
      revoked: false,
    })
    changed = true
  }
  if (changed) {
    saveToDisk()
    // CRITICAL: do NOT trigger scheduleAccountSync here.
    //
    // Earlier this called `setImmediate(() => scheduleAccountSync(SYSTEM_ACCOUNT_ID))`
    // to mirror the adminKeys to Telegram. That deferred sync ran BEFORE the
    // cold-boot rehydrateFromTelegram setImmediate (queued later in module
    // init), so on a serverless cold boot with an empty store, the sync built
    // a manifest containing ONLY the admin user + admin keys (no regular
    // users / API keys yet) and uploaded+pinned it to Telegram — clobbering
    // the real pinned manifest with all the user data. The subsequent
    // rehydrate then fetched the (now admin-only) manifest and restored 0
    // entries because everything in it was already in the local store from
    // the seed step. Net effect: regular users became unrecoverable on
    // serverless cold boots ("Unauthorized" on every request with their
    // kv_live_* key), even though the data was in Telegram moments before.
    //
    // The admin keys are persisted to the local JSON cache via saveToDisk()
    // (sufficient for the dev server, which has a persistent filesystem).
    // On Vercel, the admin keys are re-seeded from `ADMIN_API_KEYS` env var
    // on every cold boot — they don't NEED to be eagerly synced to Telegram.
    // They will be synced the next time a user-triggered write (e.g. creating
    // a table / record / API key via the dashboard) calls scheduleAccountSync,
    // by which point the local store already has the full state — non-destructive.
  }
}

/** Ensure the admin user exists and return it (for authenticate()). */
export function getOrCreateAdminUser(): UserRecord {
  return ensureAdminUser()
}

/** List ALL users (excluding the virtual admin) with summary stats for the admin dashboard. */
export function adminListAllUsers() {
  return store.users
    .filter((u) => u.id !== ADMIN_DB_USER_ID)
    .map((u) => {
      const apiKeys = store.apiKeys.filter((k) => k.userId === u.id)
      const records = store.records.filter((r) => r.userId === u.id)
      const files = store.files.filter((f) => f.userId === u.id)
      const collections = listCollections(u.id)
      return {
        id: u.id,
        userId: u.userId,
        name: u.name,
        email: u.email,
        plan: u.plan,
        createdAt: u.createdAt,
        stats: {
          apiKeys: apiKeys.length,
          activeApiKeys: apiKeys.filter((k) => !k.revoked).length,
          records: records.length,
          collections: collections.length,
          files: files.length,
          fileBytes: files.reduce((s, f) => s + f.size, 0),
        },
      }
    })
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
}

/** Get a single user's full data (collections, records, files, api keys) for the admin dashboard. */
export function adminGetUserDetail(dbUserId: string) {
  const user = store.users.find((u) => u.id === dbUserId)
  if (!user) return null
  const apiKeys = listApiKeys(dbUserId)
  const records = listRecords(dbUserId, undefined)
  const files = listFileRecords(dbUserId)
  const collections = listCollections(dbUserId)
  const telegramConfig = getTelegramConfig(dbUserId)
  return {
    user: {
      id: user.id,
      userId: user.userId,
      name: user.name,
      email: user.email,
      plan: user.plan,
      createdAt: user.createdAt,
    },
    apiKeys: apiKeys.map((k) => ({
      id: k.id,
      name: k.name,
      keyPrefix: k.key.slice(0, 12) + '…',
      createdAt: k.createdAt,
      lastUsedAt: k.lastUsedAt,
      revoked: k.revoked,
    })),
    records: records.map((r) => ({
      id: r.id,
      collection: r.collection,
      key: r.key,
      value: r.value,
      valueType: r.valueType,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    })),
    files: files.map((f) => ({
      id: f.id,
      fileId: f.fileId,
      fileName: f.fileName,
      mimeType: f.mimeType,
      size: f.size,
      isPublic: f.isPublic,
      downloads: f.downloads,
      storageMode: f.storageMode ?? 'server',
      label: f.label,
      createdAt: f.createdAt,
    })),
    collections: collections.map((c) => ({
      name: c.name,
      count: c.records,
      createdAt: c.createdAt,
    })),
    telegramConfig: telegramConfig
      ? {
          chatId: telegramConfig.chatId,
          label: telegramConfig.label,
          hasCustomBotToken: telegramConfig.hasCustomBotToken,
        }
      : null,
  }
}

/** List ALL files across ALL users (for the admin file browser). */
export function adminListAllFiles() {
  return store.files
    .filter((f) => f.userId !== ADMIN_DB_USER_ID)
    .map((f) => {
      const user = store.users.find((u) => u.id === f.userId)
      return {
        id: f.id,
        fileId: f.fileId,
        fileName: f.fileName,
        mimeType: f.mimeType,
        size: f.size,
        isPublic: f.isPublic,
        downloads: f.downloads,
        storageMode: f.storageMode ?? 'server',
        label: f.label,
        createdAt: f.createdAt,
        owner: {
          id: f.userId,
          userId: user?.userId ?? '?',
          name: user?.name ?? null,
          email: user?.email ?? null,
        },
      }
    })
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
}

/** Find any file by id (admin override — works across all users). */
export function adminFindFileById(id: string): FileRecord | null {
  return store.files.find((f) => f.id === id) ?? null
}

/** Get aggregate stats across ALL users for the admin dashboard. */
export function adminGetGlobalStats() {
  const realUsers = store.users.filter((u) => u.id !== ADMIN_DB_USER_ID)
  const realFiles = store.files.filter((f) => f.userId !== ADMIN_DB_USER_ID)
  const realRecords = store.records.filter((r) => r.userId !== ADMIN_DB_USER_ID)
  const realApiKeys = store.apiKeys.filter((k) => k.userId !== ADMIN_DB_USER_ID)
  return {
    users: realUsers.length,
    records: realRecords.length,
    files: realFiles.length,
    fileBytes: realFiles.reduce((s, f) => s + f.size, 0),
    apiKeys: realApiKeys.length,
    activeApiKeys: realApiKeys.filter((k) => !k.revoked).length,
    collections: new Set(realRecords.map((r) => r.collection)).size,
    adminKeys: store.adminKeys.length,
  }
}

/**
 * Promote a regular user (identified by their kv_live API key) to admin.
 * Mints a new `onyxbase_<hex>` key for them. Returns null if the kv_live key
 * is invalid or revoked.
 */
export function adminPromoteUser(kvLiveKey: string, label?: string): AdminKeyRecord | null {
  const apiKey = store.apiKeys.find((k) => k.key === kvLiveKey && !k.revoked)
  if (!apiKey) return null
  const user = store.users.find((u) => u.id === apiKey.userId)
  if (!user) return null

  const newKey = `onyxbase_${crypto.randomBytes(8).toString('hex')}`
  const adminKey: AdminKeyRecord = {
    id: cuid(),
    key: newKey,
    label: label?.trim() || `Promoted from ${user.email ?? user.userId}`,
    createdAt: new Date().toISOString(),
    createdBy: 'promoted',
    promotedFromUserId: user.id,
    promotedFromUserEmail: user.email,
    revoked: false,
  }
  store.adminKeys.push(adminKey)
  saveToDisk()
  // V4: adminKeys live in the __system__ account manifest.
  scheduleAccountSync(SYSTEM_ACCOUNT_ID)
  return adminKey
}

/** List all admin keys (with sensitive fields redacted for display). */
export function adminListAdminKeys() {
  return store.adminKeys
    .map((k) => ({
      id: k.id,
      key: k.key,
      label: k.label,
      createdAt: k.createdAt,
      createdBy: k.createdBy,
      promotedFromUserEmail: k.promotedFromUserEmail,
      isBootstrap: k.key === BOOTSTRAP_ADMIN_KEY,
      revoked: k.revoked,
    }))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
}

/** Revoke an admin key (the bootstrap key cannot be revoked). */
export function adminRevokeAdminKey(id: string): AdminKeyRecord | null {
  const k = store.adminKeys.find((x) => x.id === id && x.key !== BOOTSTRAP_ADMIN_KEY)
  if (!k) return null
  k.revoked = true
  saveToDisk()
  // V4: adminKeys live in the __system__ account manifest.
  scheduleAccountSync(SYSTEM_ACCOUNT_ID)
  return k
}
