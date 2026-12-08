import { withApiHandler as wrap } from '@/lib/with-api-handler'
import {
  createSpace, listSpaces, getSpace, updateSpace, deleteSpace,
  listDocuments, ingestDocument, deleteDocument, renameDocument, reindexDocument,
  searchKnowledge, recallStats,
} from '@/lib/fusion/recall'
import { getRecord } from '@/lib/fusion/records'

export const runtime = 'nodejs'
export const maxDuration = 60

/** GET /api/fusion/recall — spaces + stats (dashboard). */
export const GET = wrap({ operation: 'fusion.recall.overview', handler: async (req, ctx) => {
  const user = ctx.user as import('@/lib/auth').AuthenticatedUser
  const spaces = await listSpaces(user)
  const stats = await recallStats(user)
  const docs = await listDocuments(user)
  return ctx.ok({ spaces, stats, documents: docs.slice(0, 200) })
}})

/** POST /api/fusion/recall — create a space, ingest a document, or search.
 * Body discriminator: {action: 'space'|'ingest'|'search'|'update'|'delete'|'doc-delete'|'rename'|'reindex'} */
export const POST = wrap({ operation: 'fusion.recall.action', handler: async (req, ctx) => {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
  const action = String(body.action ?? '')
  const user = ctx.user as import('@/lib/auth').AuthenticatedUser

  if (action === 'space') {
    const r = await createSpace(user, {
      name: String(body.name ?? ''),
      description: body.description ? String(body.description) : undefined,
      chunkSize: body.chunkSize ? Number(body.chunkSize) : undefined,
      chunkOverlap: body.chunkOverlap ? Number(body.chunkOverlap) : undefined,
      searchMode: body.searchMode === 'hybrid' ? 'hybrid' : 'keyword',
      retrievalLimit: body.retrievalLimit ? Number(body.retrievalLimit) : undefined,
    })
    if ('error' in r) return ctx.fail(String(r.error), 400)
    return ctx.ok({ space: r })
  }

  if (action === 'update') {
    const r = await updateSpace(user, String(body.id ?? ''), {
      name: body.name !== undefined ? String(body.name) : undefined,
      description: body.description !== undefined ? String(body.description) : undefined,
      chunkSize: body.chunkSize !== undefined ? Number(body.chunkSize) : undefined,
      chunkOverlap: body.chunkOverlap !== undefined ? Number(body.chunkOverlap) : undefined,
      searchMode: body.searchMode !== undefined ? (body.searchMode === 'hybrid' ? 'hybrid' : 'keyword') : undefined,
      retrievalLimit: body.retrievalLimit !== undefined ? Number(body.retrievalLimit) : undefined,
    })
    if ('error' in r) return ctx.fail(String(r.error), 400)
    return ctx.ok({ space: r })
  }

  if (action === 'delete') {
    const r = await deleteSpace(user, String(body.id ?? ''))
    return ctx.ok({ ...r })
  }

  if (action === 'ingest') {
    const space = await getSpace(user, String(body.spaceId ?? ''))
    if (!space) return ctx.fail('Space not found.', 404)
    // Three ingest sources:
    //   text  → pasted text
    //   url   → guarded fetch (Recall website ingestion)
    //   fileId → an already-stored file (NO duplicate upload — refs reused)
    const source = String(body.source ?? 'text')
    if (source === 'text') {
      const text = String(body.text ?? '')
      if (!text.trim()) return ctx.fail('Text is empty.', 400)
      const r = await ingestDocument(user, space, {
        filename: String(body.filename ?? 'pasted.txt'),
        text,
        source: 'paste',
      })
      if ('error' in r) return ctx.fail(String(r.error), 400)
      return ctx.ok({ document: r })
    }
    if (source === 'url') {
      const { guardedFetch } = await import('@/lib/fusion/ssrf')
      const url = String(body.url ?? '')
      const gf = await guardedFetch(url, { timeoutMs: 20_000, maxBytes: 20 * 1024 * 1024 })
      if (!gf.ok) return ctx.fail(gf.error, 400)
      const r = await ingestDocument(user, space, {
        filename: url.split('/').pop()?.slice(0, 120) || 'fetched.txt',
        bytes: gf.bytes,
        source: 'fetch',
        mimeType: gf.contentType ?? 'text/plain',
      })
      if ('error' in r) return ctx.fail(String(r.error), 400)
      return ctx.ok({ document: r })
    }
    if (source === 'file') {
      const fileId = String(body.fileId ?? '')
      const { findFileById, resolveFileBotToken, resolveFileBotApiBaseUrl } = await import('@/lib/data-store')
      const { downloadDocumentBytes } = await import('@/lib/telegram')
      const file = findFileById(user.dbUserId, fileId)
      if (!file) return ctx.fail('Stored file not found.', 404)
      const bytes = await downloadDocumentBytes(file.telegramFileId, resolveFileBotToken(file), resolveFileBotApiBaseUrl(file))
      if (bytes === null) return ctx.fail('The stored bytes could not be read from storage.', 502)
      const r = await ingestDocument(user, space, {
        filename: file.fileName,
        bytes,
        source: 'existing',
        fileId: file.id,
        mimeType: file.mimeType,
      })
      if ('error' in r) return ctx.fail(String(r.error), 400)
      return ctx.ok({ document: r })
    }
    return ctx.fail('Unknown ingest source (use text | url | file).', 400)
  }

  if (action === 'doc-delete') {
    const ok = await deleteDocument(user, String(body.id ?? ''))
    return ctx.ok({ deleted: ok })
  }

  if (action === 'rename') {
    const ok = await renameDocument(user, String(body.id ?? ''), String(body.name ?? ''))
    return ctx.ok({ renamed: ok })
  }

  if (action === 'reindex') {
    const r = await reindexDocument(user, String(body.id ?? ''))
    if ('error' in r) return ctx.fail(String(r.error), 400)
    return ctx.ok({ document: r })
  }

  if (action === 'search') {
    const space = await getSpace(user, String(body.spaceId ?? ''))
    if (!space) return ctx.fail('Space not found.', 404)
    const r = await searchKnowledge(user, space, {
      query: String(body.query ?? ''),
      limit: body.limit !== undefined ? Number(body.limit) : undefined,
      mode: body.mode === 'hybrid' ? 'hybrid' : body.mode === 'keyword' ? 'keyword' : undefined,
    })
    if (!r.query.trim()) return ctx.fail('Query is empty.', 400)
    return ctx.ok({ ...r })
  }

  return ctx.fail('Unknown action.', 400)
}})

/** GET one document detail via ?doc= — chunks, status, metadata. */
export const PUT = wrap({ operation: 'fusion.recall.doc', handler: async (req, ctx) => {
  const docId = req.nextUrl.searchParams.get('doc') ?? ''
  const { FUSION_COLLECTIONS, listRecords } = await import('@/lib/fusion/records')
  const user = ctx.user as import('@/lib/auth').AuthenticatedUser
  const doc = await getRecord<import('@/lib/fusion/recall').KnowledgeDoc>(user, FUSION_COLLECTIONS.recallDocs, docId)
  if (!doc) return ctx.fail('Document not found.', 404)
  const chunks = (await listRecords<import('@/lib/fusion/recall').KnowledgeChunk>(user, FUSION_COLLECTIONS.recallChunks))
    .filter((c) => c.value.docId === docId)
    .map((c) => ({ id: c.value.id, index: c.value.index, heading: c.value.heading, page: c.value.page, bytes: Buffer.byteLength(c.value.content, 'utf-8'), preview: c.value.content.slice(0, 200) }))
    .sort((a, b) => a.index - b.index)
  return ctx.ok({ document: doc, chunks })
}})
