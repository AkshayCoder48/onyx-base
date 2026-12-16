/**
 * V8 Fusion — feature registry + shared record helpers.
 *
 * The Fusion feature set (Inbox, Fetch, Alchemy, Chronicle, Share, Sweep,
 * Lens, Host, Archive, Scout, Vault, Paste, Clipboard, Inspector, Compress,
 * Snapshot, Diff, Expiry, Transfer, Recycle, Recall, Slice) is NOT a separate
 * application: every feature stores its data as records in the SAME V8
 * Fusion engine the website, REST API and Telegram bot already use, guarded
 * by the SAME auth (account keys + share tokens), and served through the
 * SAME Next.js route handlers. This module defines the system collections
 * each feature owns plus the small record encode/decode helpers they share.
 */

import { upsertRecord, upsertRecordsBulk, deleteRecord, listRecordsAsync, findRecordAsync, awaitDurabilityGate, SYSTEM_COLLECTION_NAMES } from '@/lib/data-store'
import type { AuthenticatedUser } from '@/lib/auth'

// ─── System collections owned by Fusion features ─────────────────────────────

export const FUSION_COLLECTIONS = {
  /** Share — share-link records (distinct from the account share-token ring). */
  shareLinks: '__share_links__',
  /** Recycle — soft-deleted files + keys awaiting purge. */
  recycle: '__recycle__',
  /** Snapshot — collection snapshot records. */
  snapshots: '__snapshots__',
  /** Chronicle — file version chains. */
  fileVersions: '__file_versions__',
  /** Vault — encrypted secret records. */
  vault: '__vault__',
  /** Paste — text/code snippet records. */
  paste: '__paste__',
  /** Expiry — expiration metadata rides on the records themselves (TTL) plus
   * this registry for files (which have no TTL field of their own). */
  expiry: '__expiry__',
  /** Transfer — operation journal (audit + resumability). */
  transfer: '__transfer__',
  /** Recall — knowledge-space registry. */
  recallSpaces: '__recall_spaces__',
  /** Recall — document registry (per space). */
  recallDocs: '__recall_docs__',
  /** Recall — chunk index (keyword). */
  recallChunks: '__recall_chunks__',
  /** Sweep — duplicate report records (content hash → file ids). */
  sweep: '__sweep__',
  /** Compress — archive bookkeeping. */
  compress: '__compress__',
  /** Alchemy — transformation job records. */
  alchemy: '__alchemy__',
  /** Inspector / Scout — search history. */
  searchHistory: '__search_history__',
  /** Host — static asset serving configs. */
  host: '__host__',
} as const

/** Register every Fusion collection as a system collection (never versioned,
 * never webhook-fired, never swept as ordinary user data). Idempotent — call
 * once at module load of the first Fusion route. */
export function ensureFusionCollections(): void {
  for (const name of Object.values(FUSION_COLLECTIONS)) SYSTEM_COLLECTION_NAMES.add(name)
}
ensureFusionCollections()

// ─── Record encode/decode ────────────────────────────────────────────────────

/** Serialize a Fusion record's JSON value (records store strings). */
export function encode(value: unknown): string {
  return JSON.stringify(value ?? null)
}

/** Parse a Fusion record value; null when unreadable. */
export function decode<T>(raw: string | unknown): T | null {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw
    return (v ?? null) as T | null
  } catch {
    return null
  }
}

/** Persist (or overwrite) one Fusion record. */
export function putRecord(
  user: AuthenticatedUser,
  collection: string,
  key: string,
  value: unknown,
): void {
  upsertRecord(user.dbUserId, user.userId, {
    collection,
    key,
    value: encode(value),
    valueType: 'object',
  })
}

/** Bulk-persist Fusion records in a single engine pass (used for Recall chunks). */
export function putRecordsBulk(
  user: AuthenticatedUser,
  collection: string,
  items: Array<{ key: string; value: unknown }>,
): number {
  if (items.length === 0) return 0
  return upsertRecordsBulk(
    user.dbUserId,
    user.userId,
    items.map((item) => ({
      collection,
      key: item.key,
      value: encode(item.value),
      valueType: 'object',
    })),
  )
}

/** Flush pending Fusion writes to Telegram so reads after cold start stay consistent. */
export async function flushFusion(
  user: AuthenticatedUser,
  what = 'fusion',
  opts?: { strict?: boolean; budgetMs?: number },
): Promise<boolean> {
  return awaitDurabilityGate(user.userId, what, opts).catch(() => false)
}

/** Read one Fusion record (decoded), or null. */
export async function getRecord<T>(
  user: AuthenticatedUser,
  collection: string,
  key: string,
): Promise<T | null> {
  const rec = await findRecordAsync(user.dbUserId, collection, key)
  if (!rec) return null
  return decode<T>(rec.value)
}

/** Remove one Fusion record. Returns true when it existed. */
export function removeRecord(user: AuthenticatedUser, collection: string, key: string): boolean {
  return deleteRecord(user.dbUserId, collection, key) !== null
}

/** List + decode every record of a Fusion collection. */
export async function listRecords<T>(
  user: AuthenticatedUser,
  collection: string,
): Promise<Array<{ key: string; value: T }>> {
  const rows = await listRecordsAsync(user.dbUserId, collection)
  const out: Array<{ key: string; value: T }> = []
  for (const r of rows) {
    const v = decode<T>(r.value)
    if (v !== null) out.push({ key: r.key, value: v })
  }
  return out
}

// ─── Shared limits ───────────────────────────────────────────────────────────

/** Max paste size (configurable via env; 64 KB default). */
export const PASTE_MAX_BYTES = Number(process.env.FUSION_PASTE_MAX_BYTES ?? 64 * 1024)
/** Max vault secret size (configurable; 16 KB default). */
export const VAULT_MAX_BYTES = Number(process.env.FUSION_VAULT_MAX_BYTES ?? 16 * 1024)
/** Max fetch import size (configurable; 20 MB default — matches the cloud Bot
 * API download cap so a fetched file can actually be stored). */
export const FETCH_MAX_BYTES = Number(process.env.FUSION_FETCH_MAX_BYTES ?? 20 * 1024 * 1024)
/** Fetch network timeout (ms). */
export const FETCH_TIMEOUT_MS = Number(process.env.FUSION_FETCH_TIMEOUT_MS ?? 20_000)
/** Recycle retention days (configurable; 30 default). */
export const RECYCLE_RETENTION_DAYS = Number(process.env.FUSION_RECYCLE_RETENTION_DAYS ?? 30)
/** Share-link download cap default. */
export const SHARE_MAX_DOWNLOADS = 10_000

/** Short random id generator (cuid-free — no import weight). */
export function rid(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

/** True when an ISO timestamp is in the past. */
export function isPast(iso: string | null | undefined): boolean {
  if (!iso) return false
  const t = Date.parse(iso)
  return Number.isFinite(t) && t <= Date.now()
}
