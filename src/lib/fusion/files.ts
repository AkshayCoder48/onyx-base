/**
 * V8 Fusion — Scout (unified search), Inbox (incoming-files view),
 * Fetch (URL import), Host (static asset serving), Compress (ZIP).
 *
 * Scout: one query across collections, keys, file names, file metadata,
 * snippets and knowledge documents — with type/date/bucket filters,
 * pagination and search history.
 * Inbox: a live view over the files list + fetch/alchemy/telegram sources.
 * Fetch: guarded URL import → uploadFile (bytes → Telegram document).
 * Host: per-file public asset serving with cache-control + CORS config.
 * Compress: create ZIPs from selected files / extract ZIP archives into
 * the file store (path-validated, bomb-capped).
 */

import { createHash } from 'node:crypto'
import type { AuthenticatedUser } from '@/lib/auth'
import { FUSION_COLLECTIONS, putRecord, listRecords, rid, FETCH_MAX_BYTES, FETCH_TIMEOUT_MS } from './records'
import { listFileRecords, findFileById, uploadFile, listRecordsAsync, deleteFileRecord } from '@/lib/data-store'
import { zipEntries, unzipEntries, safeEntryName, type ZipInput } from './zip'
import { guardedFetch } from './ssrf'

// ═══════════════════════ Scout (unified search) ═════════════════════════════

export interface ScoutHit {
  kind: 'collection' | 'key' | 'file' | 'paste' | 'knowledge'
  id: string
  title: string
  subtitle: string
  collection?: string
  bucket?: string | null
  updatedAt: string
  score: number
}

export interface ScoutOpts {
  q: string
  kind?: Array<ScoutHit['kind']>
  collection?: string
  bucket?: string
  since?: string
  limit?: number
  offset?: number
}

export async function scout(user: AuthenticatedUser, opts: ScoutOpts): Promise<{ hits: ScoutHit[]; total: number; tookMs: number }> {
  const start = Date.now()
  const q = opts.q.trim().toLowerCase()
  if (!q) return { hits: [], total: 0, tookMs: 0 }
  const want = opts.kind ?? ['collection', 'key', 'file', 'paste', 'knowledge']
  const hits: ScoutHit[] = []

  if (want.includes('key') || want.includes('collection')) {
    const rows = await listRecordsAsync(user.dbUserId, opts.collection ?? undefined)
    for (const r of rows) {
      if (opts.since && r.updatedAt < opts.since) continue
      const hay = `${r.collection}/${r.key} ${r.value}`.toLowerCase()
      const idx = hay.indexOf(q)
      if (idx === -1) continue
      hits.push({
        kind: 'key',
        id: `${r.collection}~${r.key}`,
        title: r.key,
        subtitle: `${r.collection} · ${r.value.slice(0, 120)}`,
        collection: r.collection,
        updatedAt: r.updatedAt,
        score: 3 + (r.key.toLowerCase().includes(q) ? 2 : 0),
      })
    }
    // Collections surface as name hits.
    const seen = new Set<string>()
    for (const r of rows) {
      if (seen.has(r.collection)) continue
      seen.add(r.collection)
      if (r.collection.toLowerCase().includes(q)) {
        hits.push({
          kind: 'collection',
          id: r.collection,
          title: r.collection,
          subtitle: 'collection',
          collection: r.collection,
          updatedAt: r.updatedAt,
          score: 2,
        })
      }
    }
  }

  if (want.includes('file')) {
    for (const f of listFileRecords(user.dbUserId)) {
      if (opts.bucket && (f.bucket ?? null) !== opts.bucket) continue
      if (opts.since && f.updatedAt < opts.since) continue
      const hay = `${f.fileName} ${f.mimeType} ${f.bucket ?? ''} ${f.label ?? ''}`.toLowerCase()
      if (!hay.includes(q)) continue
      hits.push({
        kind: 'file',
        id: f.id,
        title: f.fileName,
        subtitle: `${f.mimeType} · ${(f.size / 1024).toFixed(1)} KB${f.bucket ? ` · ${f.bucket}` : ''}`,
        bucket: f.bucket ?? null,
        updatedAt: f.updatedAt,
        score: 4 + (f.fileName.toLowerCase().includes(q) ? 2 : 0),
      })
    }
  }

  if (want.includes('paste')) {
    const pastes = await listRecords<import('./paste').PasteSnippet>(user, FUSION_COLLECTIONS.paste)
    for (const p of pastes.map((r) => r.value)) {
      if (opts.since && p.updatedAt < opts.since) continue
      if (!`${p.title} ${p.content}`.toLowerCase().includes(q)) continue
      hits.push({
        kind: 'paste',
        id: p.id,
        title: p.title,
        subtitle: `paste · ${p.language} · ${Buffer.byteLength(p.content, 'utf-8')} bytes`,
        updatedAt: p.updatedAt,
        score: 3,
      })
    }
  }

  if (want.includes('knowledge')) {
    const docs = await listRecords<import('./recall').KnowledgeDoc>(user, FUSION_COLLECTIONS.recallDocs)
    for (const d of docs.map((r) => r.value)) {
      if (opts.since && d.createdAt < opts.since) continue
      if (!d.filename.toLowerCase().includes(q)) continue
      hits.push({ kind: 'knowledge', id: d.id, title: d.filename, subtitle: `knowledge doc · ${d.chunkCount} chunks · ${d.status}`, updatedAt: d.createdAt, score: 3 })
    }
  }

  hits.sort((a, b) => b.score - a.score || (a.updatedAt < b.updatedAt ? 1 : -1))
  const total = hits.length
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200)
  const offset = Math.max(0, opts.offset ?? 0)
  // Search history (recent searches list).
  putRecord(user, FUSION_COLLECTIONS.searchHistory, `q:${Date.now().toString(36)}`, {
    q: opts.q.trim().slice(0, 200),
    at: new Date().toISOString(),
    hits: total,
  })
  return { hits: hits.slice(offset, offset + limit), total, tookMs: Date.now() - start }
}

export async function recentSearches(user: AuthenticatedUser) {
  const rows = await listRecords<{ q: string; at: string; hits: number }>(user, FUSION_COLLECTIONS.searchHistory)
  return rows
    .map((r) => r.value)
    .sort((a, b) => (a.at < b.at ? 1 : -1))
    .slice(0, 20)
}

// ═══════════════════════ Inbox (incoming files view) ═════════════════════════

export interface InboxItem {
  id: string
  fileName: string
  mimeType: string
  size: number
  bucket: string | null
  label: string | null
  isPublic: boolean
  source: 'upload' | 'telegram' | 'fetch' | 'alchemy' | 'compress'
  createdAt: string
  uploads: number
}

const SOURCE_RE = /^alchemy:|^extract|^zip:|^fetch:/

function inferSource(f: { label: string | null }): InboxItem['source'] {
  const label = f.label ?? ''
  if (label.startsWith('alchemy')) return 'alchemy'
  if (label.startsWith('fetch:')) return 'fetch'
  if (label.startsWith('zip:')) return 'compress'
  if (label.startsWith('telegram')) return 'telegram'
  return 'upload'
}

/** The inbox IS the files list — one view over every incoming source,
 * newest first, with per-source filters. No second storage. */
export function inbox(user: AuthenticatedUser, opts?: { source?: InboxItem['source']; bucket?: string; q?: string; limit?: number; offset?: number }) {
  let files = listFileRecords(user.dbUserId)
  if (opts?.bucket) files = files.filter((f) => (f.bucket ?? null) === opts.bucket)
  if (opts?.source) files = files.filter((f) => inferSource(f) === opts.source)
  if (opts?.q) files = files.filter((f) => f.fileName.toLowerCase().includes(opts.q!.toLowerCase()))
  const total = files.length
  const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200)
  const offset = Math.max(0, opts?.offset ?? 0)
  const items: InboxItem[] = files.slice(offset, offset + limit).map((f) => ({
    id: f.id,
    fileName: f.fileName,
    mimeType: f.mimeType,
    size: f.size,
    bucket: f.bucket ?? null,
    label: f.label,
    isPublic: f.isPublic,
    source: inferSource(f),
    createdAt: f.createdAt,
    uploads: 1,
  }))
  return { items, total }
}

// ═══════════════════════ Fetch (URL import) ═════════════════════════════════

export interface FetchHistoryEntry {
  id: string
  url: string
  fileName: string
  fileId: string | null
  bytes: number
  status: 'ok' | 'failed'
  error: string | null
  at: string
}

/** Import a remote file into storage. Full SSRF guard + size cap + timeout. */
export async function fetchImport(
  user: AuthenticatedUser,
  url: string,
  opts: { bucket?: string | null; label?: string | null },
): Promise<{ ok: true; file: { id: string; fileName: string; size: number } } | { ok: false; error: string }> {
  const entry: FetchHistoryEntry = {
    id: rid('fch'),
    url,
    fileName: '',
    fileId: null,
    bytes: 0,
    status: 'failed',
    error: null,
    at: new Date().toISOString(),
  }
  const result = await guardedFetch(url, { timeoutMs: FETCH_TIMEOUT_MS, maxBytes: FETCH_MAX_BYTES })
  if (!result.ok) {
    entry.error = result.error
    putRecord(user, FUSION_COLLECTIONS.searchHistory, `fetch:${entry.id}`, entry)
    return { ok: false, error: result.error }
  }
  const fileName = guessFileName(url, result.finalUrl, result.contentType)
  const mime = result.contentType?.split(';')[0]?.trim() || guessMime(fileName)
  const up = await uploadFile(user.dbUserId, {
    file: new Blob([new Uint8Array(result.bytes)]),
    fileName,
    mimeType: mime,
    size: result.bytes.length,
    isPublic: false,
    bucket: opts.bucket ?? null,
    label: `fetch:${new URL(url).hostname}${opts.label ? ` ${opts.label}` : ''}`.slice(0, 200),
  })
  if ('error' in up) {
    entry.error = up.error
    putRecord(user, FUSION_COLLECTIONS.searchHistory, `fetch:${entry.id}`, entry)
    return { ok: false, error: up.error }
  }
  entry.fileName = fileName
  entry.fileId = up.record.id
  entry.bytes = result.bytes.length
  entry.status = 'ok'
  putRecord(user, FUSION_COLLECTIONS.searchHistory, `fetch:${entry.id}`, entry)
  return { ok: true, file: { id: up.record.id, fileName, size: result.bytes.length } }
}

export async function fetchHistory(user: AuthenticatedUser): Promise<FetchHistoryEntry[]> {
  const rows = await listRecords<FetchHistoryEntry>(user, FUSION_COLLECTIONS.searchHistory)
  return rows
    .map((r) => r.value)
    .filter((v) => v.id?.startsWith('fch_') || v.url !== undefined)
    .filter((v) => 'status' in v && (v.status === 'ok' || v.status === 'failed'))
    .sort((a, b) => (a.at < b.at ? 1 : -1))
    .slice(0, 50)
}

function guessFileName(url: string, finalUrl: string, contentType: string | null): string {
  const u = new URL(finalUrl || url)
  const base = decodeURIComponent(u.pathname.split('/').pop() ?? '')
  if (base && /\.[A-Za-z0-9]{1,8}$/.test(base) && !base.includes('.')) return sanitizeName(base)
  if (base && /\.[A-Za-z0-9]{1,8}$/.test(base)) return sanitizeName(base)
  const ext = contentType?.split('/')[1]?.split(';')[0] ?? 'bin'
  return sanitizeName(base || `fetch-${Date.now().toString(36)}.${ext}`)
}

function sanitizeName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'fetch.bin'
}

function guessMime(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    txt: 'text/plain', json: 'application/json', csv: 'text/csv', md: 'text/markdown', pdf: 'application/pdf',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
    mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm', zip: 'application/zip', gz: 'application/gzip',
    html: 'text/html', css: 'text/css', js: 'text/javascript', xml: 'application/xml', yaml: 'text/yaml',
  }
  return map[ext] ?? 'application/octet-stream'
}

// ═══════════════════════ Host (static asset serving config) ═════════════════

export interface HostConfig {
  fileId: string
  enabled: boolean
  path: string
  cacheControl: string
  corsOrigin: string
  version: number
  createdAt: string
  updatedAt: string
}

const HOST_PATH_RE = /^[a-z0-9][a-z0-9/_-]{0,120}$/

/** Hosted-asset configurations live in the dedicated __host__ Fusion
 * collection (registered as a system collection by records.ts). */
export const HOST_COLLECTION = '__host__'

export async function hostFile(
  user: AuthenticatedUser,
  fileId: string,
  opts: { path?: string; cacheControl?: string; corsOrigin?: string },
): Promise<HostConfig | { error: string }> {
  const file = findFileById(user.dbUserId, fileId)
  if (!file) return { error: 'File not found.' }
  const mime = file.mimeType
  // Validate the content type is a safe static asset class.
  const safe = isSafeStaticMime(mime)
  if (!safe) {
    return { error: `"${mime}" is not a servable static asset type (images, fonts, css, js, json, text). HTML is refused to prevent stored XSS via the asset host.` }
  }
  const path = (opts.path ?? file.fileName).toLowerCase().replace(/[^a-z0-9._-]/g, '-')
  if (!HOST_PATH_RE.test(path)) return { error: 'Invalid asset path.' }
  const cfg: HostConfig = {
    fileId,
    enabled: true,
    path: `${path}/v1`,
    cacheControl: opts.cacheControl ?? 'public, max-age=3600',
    corsOrigin: opts.corsOrigin ?? '*',
    version: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  putRecord(user, HOST_COLLECTION, fileId, cfg)
  return cfg
}

function isSafeStaticMime(mime: string): boolean {
  if (/^image\//.test(mime)) return true
  if (mime === 'font/woff' || mime === 'font/woff2' || mime === 'font/ttf' || mime === 'font/otf') return true
  if (mime === 'application/font-woff' || mime === 'application/font-woff2') return true
  if (mime === 'text/css' || mime === 'text/javascript' || mime === 'application/javascript') return true
  if (mime === 'application/json' || mime === 'text/plain' || mime === 'application/xml' || mime === 'text/xml') return true
  return false
}

export async function getHostConfig(user: AuthenticatedUser, fileId: string): Promise<HostConfig | null> {
  return (await listRecords<HostConfig>(user, HOST_COLLECTION)).find((r) => r.value.fileId === fileId)?.value ?? null
}

export async function unhostFile(user: AuthenticatedUser, fileId: string): Promise<boolean> {
  const { removeRecord } = await import('./records')
  return removeRecord(user, HOST_COLLECTION, fileId)
}

export async function listHosted(user: AuthenticatedUser) {
  const rows = await listRecords<HostConfig>(user, HOST_COLLECTION)
  return rows.map((r) => r.value).filter((c) => c.enabled)
}

// ═══════════════════════ Compress (ZIP create/extract) ══════════════════════

/** Create a ZIP from selected stored files; the archive itself is uploaded
 * as a new stored file (originals untouched). */
export async function compressFiles(
  user: AuthenticatedUser,
  fileIds: string[],
  opts: { toBucket?: string | null; name?: string },
): Promise<{ ok: true; fileId: string; entries: number; bytes: number } | { ok: false; error: string }> {
  if (fileIds.length === 0) return { ok: false, error: 'No files selected.' }
  if (fileIds.length > 200) return { ok: false, error: 'Compress is capped at 200 files per archive.' }
  const { resolveFileBotToken, resolveFileBotApiBaseUrl } = await import('@/lib/data-store')
  const { downloadDocumentBytes } = await import('@/lib/telegram')
  const inputs: ZipInput[] = []
  for (const fid of fileIds) {
    const file = findFileById(user.dbUserId, fid)
    if (!file) continue
    const bytes = await downloadDocumentBytes(file.telegramFileId, resolveFileBotToken(file), resolveFileBotApiBaseUrl(file))
    if (bytes === null) continue
    // Prefix duplicates so stored names never collide inside the archive.
    inputs.push({ name: dedupeName(inputs, file.fileName), data: bytes })
  }
  if (inputs.length === 0) return { ok: false, error: 'None of the selected files could be read from storage.' }
  const zip = zipEntries(inputs)
  const name = (opts.name ?? `archive-${Date.now().toString(36)}.zip`).replace(/[^A-Za-z0-9._-]/g, '_')
  const up = await uploadFile(user.dbUserId, {
    file: new Blob([new Uint8Array(zip)]),
    fileName: name.endsWith('.zip') ? name : `${name}.zip`,
    mimeType: 'application/zip',
    size: zip.length,
    isPublic: false,
    bucket: opts.toBucket ?? null,
    label: `zip:${inputs.length} files`,
  })
  if ('error' in up) return { ok: false, error: up.error }
  return { ok: true, fileId: up.record.id, entries: inputs.length, bytes: zip.length }
}

function dedupeName(inputs: ZipInput[], name: string): string {
  if (!inputs.some((i) => i.name === name)) return name
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  let n = 2
  while (inputs.some((i) => i.name === `${stem} (${n})${ext}`)) n++
  return `${stem} (${n})${ext}`
}

/** Extract a stored ZIP: every safe entry becomes a new stored file (the
 * archive itself stays). Returns the created file ids. */
export async function extractArchive(
  user: AuthenticatedUser,
  zipFileId: string,
  opts: { toBucket?: string | null; select?: string[] },
): Promise<{ ok: true; created: Array<{ fileName: string; fileId: string; bytes: number }>; skipped: string[] } | { ok: false; error: string }> {
  const file = findFileById(user.dbUserId, zipFileId)
  if (!file) return { ok: false, error: 'Archive file not found.' }
  const { resolveFileBotToken, resolveFileBotApiBaseUrl } = await import('@/lib/data-store')
  const { downloadDocumentBytes } = await import('@/lib/telegram')
  const bytes = await downloadDocumentBytes(file.telegramFileId, resolveFileBotToken(file), resolveFileBotApiBaseUrl(file))
  if (bytes === null) return { ok: false, error: 'The archive could not be read from storage.' }
  let entries
  try {
    entries = unzipEntries(bytes)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Extraction failed.' }
  }
  const created: Array<{ fileName: string; bytes: number; fileId: string }> = []
  const skipped: string[] = []
  for (const e of entries) {
    if (opts.select && !opts.select.includes(e.name)) continue
    const safe = safeEntryName(e.name)
    if (!safe.ok) {
      skipped.push(e.name)
      continue
    }
    const up = await uploadFile(user.dbUserId, {
      file: new Blob([new Uint8Array(e.data)]),
      fileName: safe.name.split('/').pop() || 'entry.bin',
      mimeType: guessMime(safe.name),
      size: e.data.length,
      isPublic: false,
      bucket: opts.toBucket ?? null,
      label: `zip:${file.fileName}/${safe.name}`.slice(0, 200),
    })
    if ('error' in up) {
      skipped.push(safe.name)
      continue
    }
    created.push({ fileName: safe.name, fileId: up.record.id, bytes: e.data.length })
  }
  return { ok: true, created, skipped }
}

/** List an archive's contents WITHOUT extracting (metadata only). */
export async function listArchive(user: AuthenticatedUser, zipFileId: string) {
  const file = findFileById(user.dbUserId, zipFileId)
  if (!file) return { error: 'Archive file not found.' }
  const { resolveFileBotToken, resolveFileBotApiBaseUrl } = await import('@/lib/data-store')
  const { downloadDocumentBytes } = await import('@/lib/telegram')
  const bytes = await downloadDocumentBytes(file.telegramFileId, resolveFileBotToken(file), resolveFileBotApiBaseUrl(file))
  if (bytes === null) return { error: 'The archive could not be read from storage.' }
  try {
    const entries = unzipEntries(bytes)
    return {
      entries: entries.map((e) => ({
        name: e.name,
        compressedSize: e.compressedSize,
        size: e.uncompressedSize,
        method: e.stored ? 'store' : 'deflate',
        crcOk: true,
      })),
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Could not read the archive.' }
  }
}

export { createHash, SOURCE_RE }
