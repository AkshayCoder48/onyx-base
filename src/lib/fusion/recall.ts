/**
 * V8 Fusion — Recall: the AI knowledge base.
 *
 * Spaces → documents → extracted text → chunks → keyword index (records in
 * the SAME V8 Fusion engine). Search supports keyword-only (always works,
 * no AI provider needed) and hybrid scoring (BM25-style keyword + optional
 * cosine similarity over locally-computed hashing embeddings — no paid
 * embedding API, purely local math). The search mode per space is reported
 * honestly ("keyword" vs "hybrid"); semantic claims are never fabricated.
 *
 * Retrieval API contract: results always carry document id, filename,
 * page/heading when available, chunk id, score — enough for the caller's AI
 * to cite "authentication.md, Page 4".
 */

import { createHash } from 'node:crypto'
import type { AuthenticatedUser } from '@/lib/auth'
import { FUSION_COLLECTIONS, getRecord, putRecord, putRecordsBulk, flushFusion, listRecords, removeRecord, isPast, rid } from './records'
import { extractDocumentText, chunkText } from './extract'

// ─── Spaces ───────────────────────────────────────────────────────────────────

export type SearchMode = 'keyword' | 'hybrid'

export interface KnowledgeSpace {
  id: string
  name: string
  description: string
  searchMode: SearchMode
  /** Chunking config. */
  chunkSize: number
  chunkOverlap: number
  retrievalLimit: number
  createdAt: string
  updatedAt: string
  docCount: number
  chunkCount: number
}

const SPACE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/

export async function createSpace(
  user: AuthenticatedUser,
  opts: { name: string; description?: string; chunkSize?: number; chunkOverlap?: number; searchMode?: SearchMode; retrievalLimit?: number },
): Promise<KnowledgeSpace | { error: string }> {
  if (!SPACE_NAME_RE.test(opts.name?.trim() ?? '')) {
    return { error: 'Space names are letters, digits, spaces, dots, underscores and hyphens (≤64 chars).' }
  }
  const spaces = await listSpaces(user)
  if (spaces.some((s) => s.name.toLowerCase() === opts.name.trim().toLowerCase())) {
    return { error: `A space named "${opts.name}" already exists.` }
  }
  const now = new Date().toISOString()
  const space: KnowledgeSpace = {
    id: rid('spc'),
    name: opts.name.trim(),
    description: opts.description?.slice(0, 400) ?? '',
    searchMode: opts.searchMode ?? 'keyword',
    chunkSize: Math.min(Math.max(opts.chunkSize ?? 1200, 300), 4000),
    chunkOverlap: Math.min(Math.max(opts.chunkOverlap ?? 150, 0), 600),
    retrievalLimit: Math.min(Math.max(opts.retrievalLimit ?? 5, 1), 50),
    createdAt: now,
    updatedAt: now,
    docCount: 0,
    chunkCount: 0,
  }
  putRecord(user, FUSION_COLLECTIONS.recallSpaces, space.id, space)
  await flushFusion(user, 'recall.space.create', { strict: true })
  return space
}

export async function listSpaces(user: AuthenticatedUser): Promise<KnowledgeSpace[]> {
  const rows = await listRecords<KnowledgeSpace>(user, FUSION_COLLECTIONS.recallSpaces)
  return rows.map((r) => r.value).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
}

export async function getSpace(user: AuthenticatedUser, id: string): Promise<KnowledgeSpace | null> {
  return getRecord<KnowledgeSpace>(user, FUSION_COLLECTIONS.recallSpaces, id)
}

export async function updateSpace(
  user: AuthenticatedUser,
  id: string,
  patch: { name?: string; description?: string; chunkSize?: number; chunkOverlap?: number; searchMode?: SearchMode; retrievalLimit?: number },
): Promise<KnowledgeSpace | { error: string }> {
  const space = await getSpace(user, id)
  if (!space) return { error: 'Space not found.' }
  if (patch.name !== undefined && !SPACE_NAME_RE.test(patch.name)) return { error: 'Invalid space name.' }
  if (patch.chunkSize !== undefined) space.chunkSize = Math.min(Math.max(patch.chunkSize, 300), 4000)
  if (patch.chunkOverlap !== undefined) space.chunkOverlap = Math.min(Math.max(patch.chunkOverlap, 0), 600)
  if (patch.searchMode !== undefined) space.searchMode = patch.searchMode
  if (patch.retrievalLimit !== undefined) space.retrievalLimit = Math.min(Math.max(patch.retrievalLimit, 1), 50)
  if (patch.description !== undefined) space.description = patch.description.slice(0, 400)
  if (patch.name !== undefined) space.name = patch.name.trim()
  space.updatedAt = new Date().toISOString()
  putRecord(user, FUSION_COLLECTIONS.recallSpaces, id, space)
  await flushFusion(user, 'recall.space.update', { strict: true })
  return space
}

export async function deleteSpace(user: AuthenticatedUser, id: string): Promise<{ ok: boolean; docs: number; chunks: number }> {
  const space = await getSpace(user, id)
  if (!space) return { ok: false, docs: 0, chunks: 0 }
  const docs = await listRecords<KnowledgeDoc>(user, FUSION_COLLECTIONS.recallDocs)
  const chunks = await listRecords<KnowledgeChunk>(user, FUSION_COLLECTIONS.recallChunks)
  let d = 0
  let c = 0
  for (const doc of docs) {
    if (doc.value.spaceId !== id) continue
    removeRecord(user, FUSION_COLLECTIONS.recallDocs, doc.value.id)
    d++
  }
  for (const ch of chunks) {
    if (ch.value.spaceId !== id) continue
    removeRecord(user, FUSION_COLLECTIONS.recallChunks, ch.value.id)
    c++
  }
  removeRecord(user, FUSION_COLLECTIONS.recallSpaces, id)
  await flushFusion(user, 'recall.space.delete', { strict: true })
  return { ok: true, docs: d, chunks: c }
}

// ─── Documents + ingestion ────────────────────────────────────────────────────

export interface KnowledgeDoc {
  id: string
  spaceId: string
  filename: string
  source: 'upload' | 'fetch' | 'telegram' | 'existing' | 'paste'
  /** Storage reference when the bytes came from a stored file (no duplicate copy). */
  fileId: string | null
  mimeType: string
  bytes: number
  contentSha: string
  status: 'pending' | 'indexed' | 'partial' | 'failed' | 'unsupported'
  statusNote: string | null
  pages: number | null
  chunkCount: number
  createdAt: string
  indexedAt: string | null
  error: string | null
}

export async function listDocuments(user: AuthenticatedUser, spaceId?: string): Promise<KnowledgeDoc[]> {
  const rows = await listRecords<KnowledgeDoc>(user, FUSION_COLLECTIONS.recallDocs)
  return rows
    .map((r) => r.value)
    .filter((d) => !spaceId || d.spaceId === spaceId)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
}

export async function getDocument(user: AuthenticatedUser, id: string): Promise<KnowledgeDoc | null> {
  return getRecord<KnowledgeDoc>(user, FUSION_COLLECTIONS.recallDocs, id)
}

/**
 * Ingest one document's bytes into a space: extract text, chunk, index.
 * When `text` is provided directly (pasted text / fetched page text) the
 * extraction step is skipped.
 */
export async function ingestDocument(
  user: AuthenticatedUser,
  space: KnowledgeSpace,
  opts: { filename: string; bytes?: Buffer; text?: string; source: KnowledgeDoc['source']; fileId?: string | null; mimeType?: string },
): Promise<KnowledgeDoc | { error: string }> {
  const now = new Date().toISOString()
  const doc: KnowledgeDoc = {
    id: rid('doc'),
    spaceId: space.id,
    filename: opts.filename.slice(0, 200),
    source: opts.source,
    fileId: opts.fileId ?? null,
    mimeType: opts.mimeType ?? 'text/plain',
    bytes: opts.bytes?.length ?? Buffer.byteLength(opts.text ?? '', 'utf-8'),
    contentSha: createHash('sha256').update(opts.bytes ?? Buffer.from(opts.text ?? '', 'utf-8')).digest('hex'),
    status: 'pending',
    statusNote: null,
    pages: null,
    chunkCount: 0,
    createdAt: now,
    indexedAt: null,
    error: null,
  }
  putRecord(user, FUSION_COLLECTIONS.recallDocs, doc.id, doc)

  // Extract.
  let text: string
  if (opts.text !== undefined) {
    text = opts.text
  } else {
    const r = extractDocumentText(opts.bytes!, opts.filename)
    if (!r.ok) {
      doc.status = 'unsupported'
      doc.error = r.error
      putRecord(user, FUSION_COLLECTIONS.recallDocs, doc.id, doc)
      await refreshSpaceCounters(user, space)
      await flushFusion(user, 'recall.doc.unsupported', { strict: true })
      return doc
    }
    if (r.note && !r.text) {
      doc.status = 'failed'
      doc.error = r.note
      putRecord(user, FUSION_COLLECTIONS.recallDocs, doc.id, doc)
      await refreshSpaceCounters(user, space)
      await flushFusion(user, 'recall.doc.failed', { strict: true })
      return doc
    }
    text = r.text
    doc.pages = r.pages ?? null
    if (r.note) doc.statusNote = r.note
  }
  await indexDocument(user, space, doc, text)
  return doc
}

// ─── Chunks + index ──────────────────────────────────────────────────────────

export interface KnowledgeChunk {
  id: string
  spaceId: string
  docId: string
  filename: string
  index: number
  content: string
  heading: string | null
  page: number | null
  contentSha: string
  /** Local hashing embedding vector (only when the space is hybrid). */
  embedding: number[] | null
  createdAt: string
}

/** Deterministic local embedding: 128-dim hashing vector (no model, no API).
 * Honest label: "hashing embedding" — semantic-ish matching, not a neural
 * embedding. Used ONLY to rank chunks within a candidate set; keyword match
 * still gates what's considered a candidate. */
export function localEmbedding(text: string, dims = 128): number[] {
  const v = new Array<number>(dims).fill(0)
  const tokens = tokenize(text)
  for (const t of tokens) {
    const h = fnv(t) % dims
    v[h]! += 1
  }
  // L2 normalize.
  const norm = Math.sqrt(v.reduce((n, x) => n + x * x, 0)) || 1
  return v.map((x) => x / norm)
}

function fnv(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? []).slice(0, 4000)
}

/** (Re)index a document: drop its old chunks, re-chunk, store. */
export async function indexDocument(user: AuthenticatedUser, space: KnowledgeSpace, doc: KnowledgeDoc, text: string): Promise<KnowledgeDoc> {
  // Invalidate the old index entries first (document changed / re-indexed).
  const old = await listRecords<KnowledgeChunk>(user, FUSION_COLLECTIONS.recallChunks)
  let removed = 0
  for (const c of old) {
    if (c.value.docId === doc.id) {
      removeRecord(user, FUSION_COLLECTIONS.recallChunks, c.value.id)
      removed++
    }
  }
  const chunks = chunkText(text, { chunkSize: space.chunkSize, overlap: space.chunkOverlap })
  const useEmbedding = space.searchMode === 'hybrid'
  const chunkItems: Array<{ key: string; value: KnowledgeChunk }> = []
  for (const ch of chunks) {
    const chunk: KnowledgeChunk = {
      id: rid('chnk'),
      spaceId: space.id,
      docId: doc.id,
      filename: doc.filename,
      index: ch.index,
      content: ch.content,
      heading: ch.heading,
      page: doc.pages && doc.pages > 1 ? estimatePage(text, ch.index, chunks.length, doc.pages) : null,
      contentSha: createHash('sha256').update(ch.content).digest('hex'),
      embedding: useEmbedding ? localEmbedding(ch.content) : null,
      createdAt: new Date().toISOString(),
    }
    chunkItems.push({ key: chunk.id, value: chunk })
  }
  putRecordsBulk(user, FUSION_COLLECTIONS.recallChunks, chunkItems)
  doc.chunkCount = chunks.length
  doc.status = chunks.length > 0 ? 'indexed' : 'failed'
  doc.indexedAt = new Date().toISOString()
  doc.error = chunks.length > 0 ? null : 'No text could be chunked (empty extraction).'
  if (removed > 0) doc.statusNote = `re-indexed (${removed} old chunks replaced)`
  putRecord(user, FUSION_COLLECTIONS.recallDocs, doc.id, doc)
  // Refresh the space counters.
  await refreshSpaceCounters(user, space)
  await flushFusion(user, 'recall.doc.index', { strict: true })
  return doc
}

/** Re-index by document id (fetches the stored bytes again when needed). */
export async function reindexDocument(user: AuthenticatedUser, docId: string): Promise<KnowledgeDoc | { error: string }> {
  const doc = await getDocument(user, docId)
  if (!doc) return { error: 'Document not found.' }
  const space = await getSpace(user, doc.spaceId)
  if (!space) return { error: 'The owning space no longer exists.' }
  let text: string
  if (doc.fileId) {
    const { findFileById, resolveFileBotToken, resolveFileBotApiBaseUrl } = await import('@/lib/data-store')
    const { downloadDocumentBytes } = await import('@/lib/telegram')
    const file = findFileById(user.dbUserId, doc.fileId)
    if (!file) return { error: 'The stored source file is gone — re-upload the document.' }
    const bytes = await downloadDocumentBytes(file.telegramFileId, resolveFileBotToken(file), resolveFileBotApiBaseUrl(file))
    if (bytes === null) return { error: 'The stored bytes could not be read from storage.' }
    const r = extractDocumentText(bytes, doc.filename)
    if (!r.ok) return { error: r.error }
    text = r.text
    doc.pages = r.pages ?? null
  } else {
    // Paste-sourced documents re-index from their stored chunks — join them.
    const chunks = await listRecords<KnowledgeChunk>(user, FUSION_COLLECTIONS.recallChunks)
    text = chunks.filter((c) => c.value.docId === docId).map((c) => c.value.content).join('\n\n')
  }
  return indexDocument(user, space, doc, text)
}

async function refreshSpaceCounters(user: AuthenticatedUser, space: KnowledgeSpace): Promise<void> {
  const docs = await listDocuments(user, space.id)
  const chunks = await listRecords<KnowledgeChunk>(user, FUSION_COLLECTIONS.recallChunks)
  space.docCount = docs.length
  space.chunkCount = chunks.filter((c) => c.value.spaceId === space.id).length
  space.updatedAt = new Date().toISOString()
  putRecord(user, FUSION_COLLECTIONS.recallSpaces, space.id, space)
}

function estimatePage(fullText: string, chunkIndex: number, chunkCount: number, pages: number): number | null {
  if (pages <= 1) return null
  // Proportional position → page estimate, clamped to the real page count.
  const p = Math.max(1, Math.min(pages, Math.round(((chunkIndex + 1) / Math.max(1, chunkCount)) * pages)))
  return p
}

export async function deleteDocument(user: AuthenticatedUser, docId: string): Promise<boolean> {
  const doc = await getDocument(user, docId)
  if (!doc) return false
  const chunks = await listRecords<KnowledgeChunk>(user, FUSION_COLLECTIONS.recallChunks)
  for (const c of chunks) {
    if (c.value.docId === docId) removeRecord(user, FUSION_COLLECTIONS.recallChunks, c.value.id)
  }
  removeRecord(user, FUSION_COLLECTIONS.recallDocs, docId)
  const space = await getSpace(user, doc.spaceId)
  if (space) await refreshSpaceCounters(user, space)
  await flushFusion(user, 'recall.doc.delete', { strict: true })
  return true
}

export async function renameDocument(user: AuthenticatedUser, docId: string, name: string): Promise<boolean> {
  const doc = await getDocument(user, docId)
  if (!doc) return false
  doc.filename = name.slice(0, 200)
  putRecord(user, FUSION_COLLECTIONS.recallDocs, docId, doc)
  await flushFusion(user, 'recall.doc.rename', { strict: true })
  return true
}

// ─── Search ───────────────────────────────────────────────────────────────────

export interface SearchResultItem {
  documentId: string
  filename: string
  content: string
  score: number
  page: number | null
  heading: string | null
  chunkId: string
}

export interface SearchResponse {
  spaceId: string
  mode: SearchMode
  query: string
  results: SearchResultItem[]
  indexSize: { chunks: number; documents: number }
}

/** BM25-lite keyword scoring + optional embedding cosine for hybrid mode. */
export async function searchKnowledge(
  user: AuthenticatedUser,
  space: KnowledgeSpace,
  opts: { query: string; limit?: number; mode?: SearchMode },
): Promise<SearchResponse> {
  const limit = Math.min(Math.max(opts.limit ?? space.retrievalLimit, 1), 50)
  const mode: SearchMode = opts.mode ?? space.searchMode
  const chunkRows = (await listRecords<KnowledgeChunk>(user, FUSION_COLLECTIONS.recallChunks)).filter(
    (c) => c.value.spaceId === space.id,
  )
  const qTokens = tokenize(opts.query)
  const qSet = new Set(qTokens)
  const qEmbedding = mode === 'hybrid' ? localEmbedding(opts.query) : null
  const scored: Array<{ chunk: KnowledgeChunk; score: number }> = []
  // Corpus stats for IDF.
  const df = new Map<string, number>()
  const parsedChunks: Array<{ chunk: KnowledgeChunk; tokens: string[]; filenameTokens: string[] }> = []
  const distinctDocIds = new Set<string>()
  for (const row of chunkRows) {
    distinctDocIds.add(row.value.docId)
    const tokens = tokenize(row.value.content)
    const filenameTokens = tokenize(row.value.filename.replace(/\.[^.]+$/, ' '))
    parsedChunks.push({ chunk: row.value, tokens, filenameTokens })
    for (const t of new Set([...tokens, ...filenameTokens])) df.set(t, (df.get(t) ?? 0) + 1)
  }
  const N = Math.max(1, parsedChunks.length)
  for (const { chunk, tokens, filenameTokens } of parsedChunks) {
    let kw = 0
    let hits = 0
    for (const qt of qSet) {
      if (!qt) continue
      const exactTf = tokens.filter((t) => t === qt).length
      const fnameExactTf = filenameTokens.filter((t) => t === qt).length
      if (exactTf > 0 || fnameExactTf > 0) {
        hits++
        const tf = exactTf + fnameExactTf * 1.5
        const idf = Math.log(1 + (N - (df.get(qt) ?? 0) + 0.5) / ((df.get(qt) ?? 0) + 0.5))
        kw += (tf * 2.2) / (tf + 1.2) * idf
        continue
      }
      if (qt.length >= 3) {
        const prefixTf = [...tokens, ...filenameTokens].filter((t) => t.startsWith(qt) || (t.length >= 3 && qt.startsWith(t))).length
        if (prefixTf > 0) {
          hits++
          const idf = Math.log(1 + (N + 0.5) / 1.5)
          kw += ((prefixTf * 1.4) / (prefixTf + 1.2)) * idf * 0.65
        }
      }
    }
    if (hits === 0) continue // keyword gates candidacy (never pure-semantic)
    let score = kw
    if (mode === 'hybrid' && qEmbedding && chunk.embedding) {
      score += 0.35 * cosine(qEmbedding, chunk.embedding)
    }
    scored.push({ chunk, score: score / (1 + Math.log(1 + chunk.content.length / 500)) })
  }
  scored.sort((a, b) => b.score - a.score)
  const results: SearchResultItem[] = scored.slice(0, limit).map((s) => ({
    documentId: s.chunk.docId,
    filename: s.chunk.filename,
    content: s.chunk.content,
    score: Math.round(s.score * 1000) / 1000,
    page: s.chunk.page,
    heading: s.chunk.heading,
    chunkId: s.chunk.id,
  }))
  return {
    spaceId: space.id,
    mode,
    query: opts.query,
    results,
    indexSize: { chunks: parsedChunks.length, documents: distinctDocIds.size },
  }
}

function cosine(a: number[], b: number[]): number {
  let dot = 0
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++) dot += a[i]! * b[i]!
  return dot // both vectors are L2-normalized
}

// ─── Dashboard stats ──────────────────────────────────────────────────────────

export async function recallStats(user: AuthenticatedUser) {
  const spaces = await listSpaces(user)
  const docs = await listDocuments(user)
  const chunks = await listRecords<KnowledgeChunk>(user, FUSION_COLLECTIONS.recallChunks)
  return {
    spaces: spaces.length,
    documents: docs.length,
    indexed: docs.filter((d) => d.status === 'indexed').length,
    pending: docs.filter((d) => d.status === 'pending').length,
    failed: docs.filter((d) => d.status === 'failed' || d.status === 'unsupported').length,
    partial: docs.filter((d) => d.status === 'partial').length,
    chunks: chunks.length,
    searchModes: [...new Set(spaces.map((s) => s.searchMode))],
    lastActivity: docs[0]?.createdAt ?? null,
  }
}

export { isPast }
