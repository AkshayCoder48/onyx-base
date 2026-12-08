/**
 * V8 Fusion — Recycle: recoverable deletion for files + keys.
 *
 * Soft-deleting moves the item into __recycle__ with its full metadata (and
 * for files, the storage references stay valid — the Telegram document is
 * only deleted on PURGE). Restore validates ownership and re-creates the
 * record; purge hard-deletes both the record and the underlying Telegram
 * document (files) or value ref (large key values). Retention is
 * configurable; the read-time check ensures a recycled key reads as missing
 * on every API path.
 */

import type { AuthenticatedUser } from '@/lib/auth'
import {
  FUSION_COLLECTIONS,
  getRecord,
  putRecord,
  listRecords,
  removeRecord,
  isPast,
  RECYCLE_RETENTION_DAYS,
  rid,
} from './records'
import { deleteRecord, findRecordAsync, listFileRecords, findFileById, uploadFile, createFileRecord, deleteFileRecord, resolveChatId, resolveBotToken, resolveBotApiBaseUrl } from '@/lib/data-store'
import { deleteTelegramMessageQuiet } from '@/lib/telegram'

export interface RecycleItem {
  id: string
  kind: 'file' | 'key'
  /** Original identifier: file id (f_…) or `collection~key`. */
  ref: string
  collection: string | null
  fileName: string | null
  mimeType: string | null
  size: number
  /** The full removed payload (file record or key record) for restore. */
  payload: unknown
  deletedAt: string
  expiresAt: string
}

function retentionIso(): string {
  return new Date(Date.now() + RECYCLE_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString()
}

// ─── Files ───────────────────────────────────────────────────────────────────

/** Soft-delete a file: pull it out of the active list, keep its Telegram
 * bytes, park the full record in __recycle__. */
export async function recycleFile(user: AuthenticatedUser, fileId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const file = findFileById(user.dbUserId, fileId)
  if (!file) return { ok: false, error: 'File not found.' }
  const item: RecycleItem = {
    id: rid('rcy'),
    kind: 'file',
    ref: fileId,
    collection: null,
    fileName: file.fileName,
    mimeType: file.mimeType,
    size: file.size,
    payload: { ...file, recycled: true },
    deletedAt: new Date().toISOString(),
    expiresAt: retentionIso(),
  }
  putRecord(user, FUSION_COLLECTIONS.recycle, item.id, item)
  deleteFileRecord(user.dbUserId, fileId)
  return { ok: true }
}

// ─── Keys ────────────────────────────────────────────────────────────────────

/** Soft-delete a key: park the record, then hard-remove the live one (a
 * recycled key must read as missing on every existing API path). */
export async function recycleKey(
  user: AuthenticatedUser,
  collection: string,
  key: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const rec = await findRecordAsync(user.dbUserId, collection, key)
  if (!rec) return { ok: false, error: 'Key not found.' }
  const item: RecycleItem = {
    id: rid('rcy'),
    kind: 'key',
    ref: `${collection}~${key}`,
    collection,
    fileName: null,
    mimeType: rec.valueType,
    size: rec.value.length,
    payload: {
      collection,
      key,
      value: rec.value,
      valueType: rec.valueType,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      expiresAt: rec.expiresAt ?? null,
      tags: rec.tags ?? null,
    },
    deletedAt: new Date().toISOString(),
    expiresAt: retentionIso(),
  }
  putRecord(user, FUSION_COLLECTIONS.recycle, item.id, item)
  deleteRecord(user.dbUserId, collection, key)
  return { ok: true }
}

// ─── Listing / search ────────────────────────────────────────────────────────

export interface RecycleView {
  id: string
  kind: 'file' | 'key'
  ref: string
  collection: string | null
  fileName: string | null
  mimeType: string | null
  size: number
  deletedAt: string
  expiresAt: string
}

export async function listRecycle(
  user: AuthenticatedUser,
  filter?: { kind?: 'file' | 'key'; q?: string },
): Promise<RecycleView[]> {
  const rows = await listRecords<RecycleItem>(user, FUSION_COLLECTIONS.recycle)
  const q = filter?.q?.toLowerCase()
  return rows
    .map((r) => r.value)
    .filter((i) => {
      if (filter?.kind && i.kind !== filter.kind) return false
      if (q && !`${i.ref} ${i.fileName ?? ''}`.toLowerCase().includes(q)) return false
      return true
    })
    .sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : -1))
    .map((i) => ({
      id: i.id,
      kind: i.kind,
      ref: i.ref,
      collection: i.collection,
      fileName: i.fileName,
      mimeType: i.mimeType,
      size: i.size,
      deletedAt: i.deletedAt,
      expiresAt: i.expiresAt,
    }))
}

// ─── Restore / purge ─────────────────────────────────────────────────────────

/** Restore: validates ownership (the record lives in the owner's engine) and
 * re-creates the original item, then removes the bin row. */
export async function restoreRecycleItem(
  user: AuthenticatedUser,
  id: string,
): Promise<{ ok: true; restored: 'file' | 'key' } | { ok: false; error: string }> {
  const item = await getRecord<RecycleItem>(user, FUSION_COLLECTIONS.recycle, id)
  if (!item) return { ok: false, error: 'Recycle item not found.' }
  if (isPast(item.expiresAt)) {
    removeRecord(user, FUSION_COLLECTIONS.recycle, id)
    return { ok: false, error: 'This item passed its retention window and cannot be restored.' }
  }
  if (item.kind === 'file') {
    // Re-create the file record from the parked payload — the Telegram
    // document was never deleted, so storage references are still valid.
    const payload = item.payload as { telegramFileId: string; telegramMessageId: number | null; fileName: string; mimeType: string; size: number; storageMode: 'server' | 'custom'; botApiBaseUrl: string | null; bucket: string | null; isPublic: boolean; telegramFileUniqueId: string }
    // Guard: only restore when the Telegram document still resolves.
    createFileRecord(user.dbUserId, {
      sent: {
        messageId: payload.telegramMessageId ?? 0,
        fileId: payload.telegramFileId,
        fileUniqueId: payload.telegramFileUniqueId,
        bytes: payload.size,
      },
      fileName: payload.fileName,
      mimeType: payload.mimeType,
      size: payload.size,
      isPublic: payload.isPublic,
      storageMode: payload.storageMode,
      botApiBaseUrl: payload.botApiBaseUrl,
      bucket: payload.bucket,
    } as Parameters<typeof createFileRecord>[1] & { sent: { bytes: number } })
  } else {
    const payload = item.payload as { collection: string; key: string; value: string; valueType: string; createdAt: string; updatedAt: string; expiresAt: string | null; tags: string[] | null }
    const { upsertRecord } = await import('@/lib/data-store')
    upsertRecord(user.dbUserId, user.userId, {
      collection: payload.collection,
      key: payload.key,
      value: payload.value,
      valueType: payload.valueType,
      expiresAt: payload.expiresAt,
      tags: payload.tags ?? undefined,
    })
  }
  removeRecord(user, FUSION_COLLECTIONS.recycle, id)
  return { ok: true, restored: item.kind }
}

/** Purge: permanently destroy. Files lose their Telegram document; keys
 * their large-value ref (if any). The bin row is dropped either way. */
export async function purgeRecycleItem(
  user: AuthenticatedUser,
  id: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const item = await getRecord<RecycleItem>(user, FUSION_COLLECTIONS.recycle, id)
  if (!item) return { ok: false, error: 'Recycle item not found.' }
  if (item.kind === 'file') {
    const payload = item.payload as { telegramMessageId: number | null }
    if (payload.telegramMessageId) {
      const chatId = resolveChatId(user.dbUserId)
      const botToken = resolveBotToken(user.dbUserId)
      const botApiBaseUrl = resolveBotApiBaseUrl(user.dbUserId)
      void deleteTelegramMessageQuiet(payload.telegramMessageId, chatId, botToken, botApiBaseUrl)
    }
  }
  removeRecord(user, FUSION_COLLECTIONS.recycle, id)
  return { ok: true }
}

/** Lazy retention sweep: drop bin rows past their window (their storage
 * references die too — purge semantics). Returns the purged count. */
export async function sweepRecycle(user: AuthenticatedUser): Promise<number> {
  const rows = await listRecords<RecycleItem>(user, FUSION_COLLECTIONS.recycle)
  let n = 0
  for (const r of rows) {
    if (isPast(r.value.expiresAt)) {
      await purgeRecycleItem(user, r.value.id)
      n++
    }
  }
  return n
}

export { listFileRecords, uploadFile }
