/**
 * V8 Fusion — Snapshot + Expiry + Transfer + Sweep + Chronicle + Alchemy +
 * Inspector backends (one module: all are thin record-engine operations).
 */

import { createHash } from 'node:crypto'
import type { AuthenticatedUser } from '@/lib/auth'
import { FUSION_COLLECTIONS, getRecord, putRecord, listRecords, removeRecord, rid, isPast } from './records'
import { listRecordsAsync, findRecordAsync, upsertRecord, deleteRecord, listFileRecords, findFileById, createFileRecord } from '@/lib/data-store'
import { chunkText, extractDocumentText } from './extract'
import { diffLines, diffJson } from './jsonpath'

// ═══════════════════════ Snapshot (collection snapshots) ═══════════════════

export interface SnapshotMeta {
  id: string
  collection: string
  keyCount: number
  bytes: number
  createdAt: string
  contentSha: string
  note: string | null
  /** The snapshot payload itself (records array). */
  records: Array<{ key: string; value: string; valueType: string; expiresAt: string | null; tags: string[] | null }>
}

export async function createSnapshot(
  user: AuthenticatedUser,
  collection: string,
  note?: string,
): Promise<SnapshotMeta> {
  const rows = await listRecordsAsync(user.dbUserId, collection)
  const records = rows.map((r) => ({
    key: r.key,
    value: r.value,
    valueType: r.valueType,
    expiresAt: r.expiresAt ?? null,
    tags: r.tags ?? null,
  }))
  const body = JSON.stringify(records)
  const snap: SnapshotMeta = {
    id: rid('snap'),
    collection,
    keyCount: records.length,
    bytes: Buffer.byteLength(body, 'utf-8'),
    createdAt: new Date().toISOString(),
    contentSha: createHash('sha256').update(body).digest('hex'),
    note: note?.slice(0, 200) ?? null,
    records,
  }
  putRecord(user, FUSION_COLLECTIONS.snapshots, snap.id, snap)
  return snap
}

export async function listSnapshots(user: AuthenticatedUser, collection?: string) {
  const rows = await listRecords<SnapshotMeta>(user, FUSION_COLLECTIONS.snapshots)
  return rows
    .map((r) => r.value)
    .filter((s) => !collection || s.collection === collection)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .map((s) => ({ id: s.id, collection: s.collection, keyCount: s.keyCount, bytes: s.bytes, createdAt: s.createdAt, contentSha: s.contentSha, note: s.note }))
}

export async function restoreSnapshot(
  user: AuthenticatedUser,
  id: string,
): Promise<{ restored: number; skipped: number } | { error: string }> {
  const snap = await getRecord<SnapshotMeta>(user, FUSION_COLLECTIONS.snapshots, id)
  if (!snap) return { error: 'Snapshot not found.' }
  // Integrity: content hash must still match the payload.
  const body = JSON.stringify(snap.records)
  if (createHash('sha256').update(body).digest('hex') !== snap.contentSha) {
    return { error: 'Snapshot integrity check failed — the record is corrupt.' }
  }
  const current = await listRecordsAsync(user.dbUserId, snap.collection)
  const currentKeys = new Set(current.map((r) => r.key))
  let restored = 0
  let skipped = 0
  for (const r of snap.records) {
    const existing = currentKeys.has(r.key) ? current.find((c) => c.key === r.key) : null
    if (existing && existing.value === r.value) {
      skipped++
      continue
    }
    upsertRecord(user.dbUserId, user.userId, {
      collection: snap.collection,
      key: r.key,
      value: r.value,
      valueType: r.valueType,
      expiresAt: r.expiresAt,
      tags: r.tags ?? undefined,
    })
    restored++
  }
  return { restored, skipped }
}

export async function renameSnapshot(user: AuthenticatedUser, id: string, note: string): Promise<boolean> {
  const snap = await getRecord<SnapshotMeta>(user, FUSION_COLLECTIONS.snapshots, id)
  if (!snap) return false
  snap.note = note.slice(0, 200)
  putRecord(user, FUSION_COLLECTIONS.snapshots, id, snap)
  return true
}

export async function deleteSnapshot(user: AuthenticatedUser, id: string): Promise<boolean> {
  return removeRecord(user, FUSION_COLLECTIONS.snapshots, id)
}

/** Compare two snapshots (metadata + a key-level value diff). */
export async function compareSnapshots(user: AuthenticatedUser, idA: string, idB: string) {
  const a = await getRecord<SnapshotMeta>(user, FUSION_COLLECTIONS.snapshots, idA)
  const b = await getRecord<SnapshotMeta>(user, FUSION_COLLECTIONS.snapshots, idB)
  if (!a || !b) return { error: 'Snapshot not found.' }
  if (a.collection !== b.collection) return { error: 'Snapshots cover different collections — not comparable.' }
  const mapA = new Map(a.records.map((r) => [r.key, r]))
  const mapB = new Map(b.records.map((r) => [r.key, r]))
  const out: Array<{ key: string; kind: 'added' | 'removed' | 'changed'; from?: string; to?: string }> = []
  for (const [k, v] of mapB) {
    if (!mapA.has(k)) out.push({ key: k, kind: 'added', to: v.value })
  }
  for (const [k, v] of mapA) {
    if (!mapB.has(k)) out.push({ key: k, kind: 'removed', from: v.value })
    else {
      const nb = mapB.get(k)!
      if (nb.value !== v.value) out.push({ key: k, kind: 'changed', from: v.value, to: nb.value })
    }
  }
  return {
    collection: a.collection,
    a: { id: a.id, createdAt: a.createdAt, keyCount: a.keyCount, bytes: a.bytes, contentSha: a.contentSha },
    b: { id: b.id, createdAt: b.createdAt, keyCount: b.keyCount, bytes: b.bytes, contentSha: b.contentSha },
    changes: out,
  }
}

// ═══════════════════════ Expiry (files + snippets registry) ═════════════════

export interface ExpiryEntry {
  ref: string
  kind: 'file' | 'paste'
  expiresAt: string
  setAt: string
}

/** Set / extend / disable expiry for a stored file (records themselves use
 * the existing record TTL). Read-time enforcement happens in the Lens/Host
 * serving paths (they check this registry before serving). */
export async function setFileExpiry(user: AuthenticatedUser, fileId: string, ttlMinutes: number | null) {
  const file = findFileById(user.dbUserId, fileId)
  if (!file) return { error: 'File not found.' }
  if (ttlMinutes === null || ttlMinutes <= 0) {
    removeRecord(user, FUSION_COLLECTIONS.expiry, `file:${fileId}`)
    return { ok: 'cleared' as const }
  }
  const entry: ExpiryEntry = {
    ref: fileId,
    kind: 'file',
    expiresAt: new Date(Date.now() + ttlMinutes * 60_000).toISOString(),
    setAt: new Date().toISOString(),
  }
  putRecord(user, FUSION_COLLECTIONS.expiry, `file:${fileId}`, entry)
  return { ok: 'set' as const, entry }
}

export async function getFileExpiry(user: AuthenticatedUser, fileId: string): Promise<ExpiryEntry | null> {
  return getRecord<ExpiryEntry>(user, FUSION_COLLECTIONS.expiry, `file:${fileId}`)
}

/** True when the file's expiry has passed — the serving paths refuse it. */
export async function isFileExpired(user: AuthenticatedUser, fileId: string): Promise<boolean> {
  const e = await getFileExpiry(user, fileId)
  return isPast(e?.expiresAt)
}

export async function listExpiringItems(user: AuthenticatedUser) {
  const rows = await listRecords<ExpiryEntry>(user, FUSION_COLLECTIONS.expiry)
  return rows.map((r) => r.value).filter((e) => !isPast(e.expiresAt)).sort((a, b) => (a.expiresAt < b.expiresAt ? -1 : 1))
}

/** Lazy expiry history: entries flip to "expired" state when read past due. */
export async function expiryHistory(user: AuthenticatedUser) {
  const rows = await listRecords<ExpiryEntry>(user, FUSION_COLLECTIONS.expiry)
  return rows.map((r) => r.value).map((e) => ({ ...e, state: isPast(e.expiresAt) ? 'expired' : 'active' }))
}

// ═══════════════════════ Transfer (move/copy between buckets) ══════════════

export interface TransferJob {
  id: string
  op: 'move' | 'copy'
  fileIds: string[]
  fromBucket: string | null
  toBucket: string
  status: 'pending' | 'done' | 'failed'
  moved: number
  createdAt: string
  finishedAt: string | null
  error: string | null
}

/** Move/copy files between buckets: metadata-only (the Telegram document
 * does not move — the record's bucket field changes). This is strictly
 * internal: no cloud-to-cloud, no external providers. */
export async function transferFiles(
  user: AuthenticatedUser,
  opts: { fileIds: string[]; toBucket: string; op: 'move' | 'copy' },
): Promise<TransferJob | { error: string }> {
  if (opts.fileIds.length === 0) return { error: 'No files selected.' }
  if (opts.fileIds.length > 500) return { error: 'Transfer is capped at 500 files per job.' }
  const { updateFileBucket } = await import('@/lib/data-store')
  const job: TransferJob = {
    id: rid('trf'),
    op: opts.op,
    fileIds: opts.fileIds,
    fromBucket: null,
    toBucket: opts.toBucket,
    status: 'pending',
    moved: 0,
    createdAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
  }
  let moved = 0
  let lastError: string | null = null
  for (const fid of opts.fileIds) {
    const file = findFileById(user.dbUserId, fid)
    if (!file) {
      lastError = `File ${fid} not found`
      continue
    }
    job.fromBucket ??= file.bucket ?? null
    const r = updateFileBucket(user.dbUserId, fid, opts.toBucket)
    if (r) moved++
  }
  job.moved = moved
  job.status = lastError && moved === 0 ? 'failed' : 'done'
  job.error = lastError
  job.finishedAt = new Date().toISOString()
  putRecord(user, FUSION_COLLECTIONS.transfer, job.id, job)
  return job
}

export async function listTransfers(user: AuthenticatedUser) {
  const rows = await listRecords<TransferJob>(user, FUSION_COLLECTIONS.transfer)
  return rows.map((r) => r.value).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 50)
}

// ═══════════════════════ Sweep (duplicate detection) ═══════════════════════

export interface SweepResult {
  groups: Array<Array<{ fileId: string; fileName: string; size: number; bucket: string | null }>>
  /** Sum of (groupSize × (groupCount − 1)) — recoverable bytes. */
  potentialSavings: number
  scanned: number
}

/** SHA-256 requires the bytes: files downloaded once per sweep via the
 * Telegram cache. Identical-name-different-content files are NOT duplicates
 * (hash equality is the only criterion, per the PRD). */
export async function sweepDuplicates(
  user: AuthenticatedUser,
  opts?: { bucket?: string },
): Promise<SweepResult> {
  const { getCachedFileDownloadUrl } = await import('@/lib/telegram')
  const { resolveFileBotToken, resolveFileBotApiBaseUrl } = await import('@/lib/data-store')
  const files = listFileRecords(user.dbUserId).filter((f) => !opts?.bucket || f.bucket === opts.bucket)
  const byHash = new Map<string, Array<{ fileId: string; fileName: string; size: number; bucket: string | null; telegramFileId: string }>>()
  for (const f of files) {
    // Download the bytes for hashing (cached URL — one RTT per file).
    const botToken = resolveFileBotToken(f)
    const botApiBaseUrl = resolveFileBotApiBaseUrl(f)
    const dl = await getCachedFileDownloadUrl(f.telegramFileId, botToken, botApiBaseUrl)
    if (!dl) continue
    try {
      const res = await fetch(dl.url)
      if (!res.ok) continue
      const buf = Buffer.from(await res.arrayBuffer())
      const sha = createHash('sha256').update(buf).digest('hex')
      let arr = byHash.get(sha)
      if (!arr) {
        arr = []
        byHash.set(sha, arr)
      }
      arr.push({ fileId: f.id, fileName: f.fileName, size: f.size, bucket: f.bucket ?? null, telegramFileId: f.telegramFileId })
    } catch {
      continue
    }
  }
  const groups = [...byHash.values()].filter((g) => g.length > 1)
  const savings = groups.reduce((n, g) => n + g[0]!.size * (g.length - 1), 0)
  const result: SweepResult = {
    groups: groups.map((g) => g.map((x) => ({ fileId: x.fileId, fileName: x.fileName, size: x.size, bucket: x.bucket }))),
    potentialSavings: savings,
    scanned: files.length,
  }
  // Park the report for the UI (deletion itself always requires explicit
  // confirmation by the user — this never auto-deletes).
  putRecord(user, FUSION_COLLECTIONS.sweep, `sweep:${new Date().toISOString()}`, {
    at: new Date().toISOString(),
    scanned: result.scanned,
    duplicateGroups: groups.length,
    potentialSavings: savings,
  })
  return result
}

// ═══════════════════════ Chronicle (file version history) ══════════════════

export interface FileVersion {
  id: string
  fileId: string
  fileName: string
  mimeType: string
  size: number
  telegramFileId: string
  telegramMessageId: number | null
  storageMode: 'server' | 'custom'
  botApiBaseUrl: string | null
  uploadedAt: string
  by: string
  label: string | null
  isCurrent: boolean
}

/** Register a new version of a file: uploads the bytes (new Telegram
 * document) and parks the previous current version in the chain. The
 * ORIGINAL file record keeps pointing at the newest version. */
export async function uploadFileVersion(
  user: AuthenticatedUser,
  fileId: string,
  payload: { file: Blob; fileName?: string; label?: string | null },
): Promise<{ ok: true; version: FileVersion } | { ok: false; error: string }> {
  const { uploadFile } = await import('@/lib/data-store')
  const existing = findFileById(user.dbUserId, fileId)
  if (!existing) return { ok: false, error: 'File not found.' }
  // Upload the new bytes as a fresh Telegram document (never overwrites the
  // old one — history is append-only).
  const up = await uploadFile(user.dbUserId, {
    file: payload.file,
    fileName: payload.fileName ?? existing.fileName,
    mimeType: existing.mimeType,
    size: payload.file.size,
    label: payload.label ?? existing.label,
    isPublic: existing.isPublic,
    bucket: existing.bucket ?? null,
  })
  if ('error' in up) return { ok: false, error: up.error }
  // Park the OLD version in the chain.
  const oldVersion: FileVersion = {
    id: rid('ver'),
    fileId: existing.id,
    fileName: existing.fileName,
    mimeType: existing.mimeType,
    size: existing.size,
    telegramFileId: existing.telegramFileId,
    telegramMessageId: existing.telegramMessageId,
    storageMode: existing.storageMode,
    botApiBaseUrl: existing.botApiBaseUrl,
    uploadedAt: existing.updatedAt,
    by: user.apiKeyName || 'account',
    label: existing.label,
    isCurrent: false,
  }
  putRecord(user, FUSION_COLLECTIONS.fileVersions, oldVersion.id, oldVersion)
  // The new upload created a NEW file record — but the version chain hangs
  // off the ORIGINAL file id, so point the chain's `fileId` at it and delete
  // the extra file record we just created (bytes already stored; refs move).
  const { deleteFileRecord } = await import('@/lib/data-store')
  deleteFileRecord(user.dbUserId, up.record.id)
  // Update the original record's storage refs to the new upload.
  const { updateFileStorageRef } = await import('@/lib/data-store')
  updateFileStorageRef(user.dbUserId, existing.id, {
    telegramFileId: up.record.telegramFileId,
    telegramMessageId: up.record.telegramMessageId,
    telegramFileUniqueId: up.record.telegramFileUniqueId,
    size: up.record.size,
    fileName: up.record.fileName,
    botApiBaseUrl: up.record.botApiBaseUrl,
  })
  const version: FileVersion = {
    id: rid('ver'),
    fileId: existing.id,
    fileName: up.record.fileName,
    mimeType: existing.mimeType,
    size: up.record.size,
    telegramFileId: up.record.telegramFileId,
    telegramMessageId: up.record.telegramMessageId,
    storageMode: up.record.storageMode,
    botApiBaseUrl: up.record.botApiBaseUrl,
    uploadedAt: new Date().toISOString(),
    by: user.apiKeyName || 'account',
    label: payload.label ?? null,
    isCurrent: true,
  }
  putRecord(user, FUSION_COLLECTIONS.fileVersions, version.id, version)
  return { ok: true, version }
}

export async function listFileVersions(user: AuthenticatedUser, fileId: string): Promise<FileVersion[]> {
  const rows = await listRecords<FileVersion>(user, FUSION_COLLECTIONS.fileVersions)
  return rows
    .map((r) => r.value)
    .filter((v) => v.fileId === fileId)
    .sort((a, b) => (a.uploadedAt < b.uploadedAt ? 1 : -1))
}

/** Restore an old version: the file record's storage refs swing back to the
 * chosen version's document (the version row itself stays — history intact). */
export async function restoreFileVersion(user: AuthenticatedUser, versionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const version = await getRecord<FileVersion>(user, FUSION_COLLECTIONS.fileVersions, versionId)
  if (!version) return { ok: false, error: 'Version not found.' }
  const { updateFileStorageRef } = await import('@/lib/data-store')
  const r = updateFileStorageRef(user.dbUserId, version.fileId, {
    telegramFileId: version.telegramFileId,
    telegramMessageId: version.telegramMessageId,
    telegramFileUniqueId: null,
    size: version.size,
    fileName: version.fileName,
    botApiBaseUrl: version.botApiBaseUrl,
  })
  if (!r) return { ok: false, error: 'File not found.' }
  return { ok: true }
}

export async function deleteFileVersion(user: AuthenticatedUser, versionId: string): Promise<boolean> {
  const version = await getRecord<FileVersion>(user, FUSION_COLLECTIONS.fileVersions, versionId)
  if (!version) return false
  if (version.isCurrent) return false
  removeRecord(user, FUSION_COLLECTIONS.fileVersions, versionId)
  return true
}

// ═══════════════════════ Alchemy (transformations) ═════════════════════════

export type AlchemyOp =
  | { kind: 'resize'; width?: number; height?: number }
  | { kind: 'compress'; level?: number }
  | { kind: 'json-format' }
  | { kind: 'text-extract' } // PDF/DOCX → text (stored as .txt)
  | { kind: 'checksum' } // SHA-256 (stored as .txt)

/** Transformations implemented WITHOUT image codecs: format-safe ops only.
 * Resize/compress of raster images would need an encoder (sharp is native +
 * heavy); we report those as unsupported in this deployment rather than
 * pretend — the PRD forbids fake capability. What IS supported: text
 * extraction, JSON formatting, checksums — plus DOCX → text. */
export async function alchemyTransform(
  user: AuthenticatedUser,
  fileId: string,
  op: AlchemyOp,
  opts: { toBucket?: string | null },
): Promise<{ ok: true; newFileId: string; note: string } | { ok: false; error: string }> {
  const { uploadFile } = await import('@/lib/data-store')
  const file = findFileById(user.dbUserId, fileId)
  if (!file) return { ok: false, error: 'File not found.' }
  const { resolveFileBotToken, resolveFileBotApiBaseUrl, resolveFileChatId } = await import('@/lib/data-store')
  const { downloadDocumentBytes } = await import('@/lib/telegram')
  const botToken = resolveFileBotToken(file)
  const botApiBaseUrl = resolveFileBotApiBaseUrl(file)
  const bytes = await downloadDocumentBytes(file.telegramFileId, botToken, botApiBaseUrl)
  if (bytes === null) return { ok: false, error: 'The stored bytes could not be read from storage.' }

  let outBytes: Buffer
  let outName: string
  let note: string
  switch (op.kind) {
    case 'json-format': {
      try {
        const parsed = JSON.parse(bytes.toString('utf-8'))
        outBytes = Buffer.from(JSON.stringify(parsed, null, 2), 'utf-8')
        outName = `${file.fileName.replace(/\.json$/i, '')}.formatted.json`
        note = 'JSON formatted + re-minified structure preserved.'
      } catch (err) {
        return { ok: false, error: `Not valid JSON: ${err instanceof Error ? err.message : 'parse failed'}` }
      }
      break
    }
    case 'text-extract': {
      const r = extractDocumentText(bytes, file.fileName)
      if (!r.ok) return { ok: false, error: r.error }
      if (!r.text) return { ok: false, error: r.note ?? 'No text could be extracted.' }
      outBytes = Buffer.from(r.text, 'utf-8')
      outName = `${file.fileName.replace(/\.[^.]+$/, '')}.extracted.txt`
      note = r.pages ? `Extracted ${r.text.length} chars across ${r.pages} page(s).` : `Extracted ${r.text.length} chars.`
      break
    }
    case 'checksum': {
      const sha = createHash('sha256').update(bytes).digest('hex')
      outBytes = Buffer.from(`${sha}  ${file.fileName}\n`, 'utf-8')
      outName = `${file.fileName}.sha256.txt`
      note = `SHA-256 computed over ${bytes.length} bytes.`
      break
    }
    case 'resize':
    case 'compress':
      return {
        ok: false,
        error:
          'Raster image resize/compress needs a native image codec (e.g. sharp) which is not bundled in this deployment — the operation was refused rather than approximated. Use the checksum/text-extract transforms, or run resize locally before upload.',
      }
  }
  // Save as a separate file (original untouched) in the chosen bucket.
  const up = await uploadFile(user.dbUserId, {
    file: new Blob([new Uint8Array(outBytes)]),
    fileName: outName,
    mimeType: outName.endsWith('.txt') ? 'text/plain' : 'application/json',
    size: outBytes.length,
    isPublic: false,
    bucket: opts.toBucket ?? file.bucket ?? null,
    label: `alchemy:${op.kind} from ${file.fileName}`,
  })
  if ('error' in up) return { ok: false, error: up.error }
  const job = { id: rid('alch'), op, fileId, at: new Date().toISOString(), outputId: up.record.id, note }
  putRecord(user, FUSION_COLLECTIONS.alchemy, job.id, job)
  return { ok: true, newFileId: up.record.id, note }
}

// ═══════════════════════ Inspector (read + validate) ═══════════════════════

/** Read a stored file's text (bounded — first `maxBytes`) + validate. */
export async function inspectFile(
  user: AuthenticatedUser,
  fileId: string,
  opts?: { maxBytes?: number },
) {
  const { resolveFileBotToken, resolveFileBotApiBaseUrl } = await import('@/lib/data-store')
  const { downloadDocumentBytes } = await import('@/lib/telegram')
  const file = findFileById(user.dbUserId, fileId)
  if (!file) return { error: 'File not found.' }
  const cap = opts?.maxBytes ?? 512 * 1024
  if (file.size > 4 * 1024 * 1024) {
    return { error: `File is ${(file.size / 1024 / 1024).toFixed(1)} MB — Inspector reads are capped at 4 MB (use Lens download for the full file).` }
  }
  const bytes = await downloadDocumentBytes(file.telegramFileId, resolveFileBotToken(file), resolveFileBotApiBaseUrl(file))
  if (bytes === null) return { error: 'The stored bytes could not be read from storage.' }
  const slice = bytes.subarray(0, cap)
  const text = slice.toString('utf-8')
  const { validateFormat } = await import('./jsonpath')
  return {
    file: { id: file.id, fileName: file.fileName, mimeType: file.mimeType, size: file.size },
    encoding: 'utf-8 (first ' + Math.min(cap, bytes.length) + ' bytes)',
    truncated: bytes.length > cap,
    text,
    validation: validateFormat(text, file.fileName),
  }
}

// ═══════════════════════ Diff (values + files + snapshots) ═════════════════

/** Diff two keys' current values (line diff for text, deep diff for JSON). */
export async function diffKeys(user: AuthenticatedUser, collection: string, keyA: string, keyB?: string) {
  const a = await findRecordAsync(user.dbUserId, collection, keyA)
  if (!a) return { error: `Key ${keyA} not found.` }
  const b = keyB ? ((await findRecordAsync(user.dbUserId, collection, keyB)) ?? null) : null
  const target = b ?? a
  return {
    a: { key: keyA, value: a.value, valueType: a.valueType },
    b: b ? { key: keyB, value: b.value, valueType: b.valueType } : null,
    sameKey: !b,
    lineDiff: diffLines(a.value, target.value),
    jsonDiff: tryJson(() => diffJson(JSON.parse(a.value), JSON.parse(target.value))),
  }
}

function tryJson<T>(fn: () => T): T | null {
  try {
    return fn()
  } catch {
    return null
  }
}

export { chunkText }
