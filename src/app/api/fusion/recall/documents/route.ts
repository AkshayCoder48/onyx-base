import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 120

/**
 * GET    /api/fusion/recall/documents?space=<id> — list documents (?space optional).
 * GET    /api/fusion/recall/documents?id=<id> — one document WITH its chunks.
 * POST   /api/fusion/recall/documents — ingest.
 *   source=text  : { spaceId, filename?, text }
 *   source=file  : { spaceId, fileId } — reuses the stored file (no duplicate upload)
 *   source=url   : { spaceId, url } — guarded URL fetch → ingest
 * PATCH  /api/fusion/recall/documents — rename { id, name }.
 * PUT    /api/fusion/recall/documents — re-index { id }.
 * DELETE /api/fusion/recall/documents?id= — remove the document + its chunks.
 */
export const GET = withApiHandler({
  operation: 'fusion.recall.documents.list',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const recall = await import('@/lib/fusion/recall')
    const { FUSION_COLLECTIONS, listRecords, getRecord } = await import('@/lib/fusion/records')
    const p = req.nextUrl.searchParams
    const id = p.get('id')
    if (id) {
      const doc = await getRecord<import('@/lib/fusion/recall').KnowledgeDoc>(user, FUSION_COLLECTIONS.recallDocs, id)
      if (!doc) return ctx.fail('Document not found.', 404)
      const chunks = (await listRecords<import('@/lib/fusion/recall').KnowledgeChunk>(user, FUSION_COLLECTIONS.recallChunks))
        .filter((c) => c.value.docId === id)
        .map((c) => ({ id: c.value.id, index: c.value.index, heading: c.value.heading, page: c.value.page, bytes: Buffer.byteLength(c.value.content, 'utf-8'), preview: c.value.content.slice(0, 300) }))
        .sort((a, b) => a.index - b.index)
      return ctx.ok({ document: doc, chunks })
    }
    const space = p.get('space') ?? undefined
    return ctx.ok({ documents: await recall.listDocuments(user, space) })
  },
})

export const POST = withApiHandler({
  operation: 'fusion.recall.documents.ingest',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const recall = await import('@/lib/fusion/recall')
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const spaceId = String(body.spaceId ?? body.space ?? '')
    const space = await recall.getSpace(user, spaceId)
    if (!space) return ctx.fail('Space not found. POST /api/fusion/recall/spaces first.', 404)
    const source = String(body.source ?? 'text')

    if (source === 'text') {
      const text = String(body.text ?? '')
      if (!text.trim()) return ctx.fail('Field `text` is required for source=text.', 400)
      const r = await recall.ingestDocument(user, space, {
        filename: String(body.filename ?? 'document.txt'),
        text,
        source: 'paste',
      })
      if ('error' in r) return ctx.fail(String(r.error), 400)
      const doc = r as import('@/lib/fusion/recall').KnowledgeDoc
      return ctx.ok({ document: doc })
    }

    if (source === 'url') {
      const { guardedFetch } = await import('@/lib/fusion/ssrf')
      const url = String(body.url ?? '')
      if (!url) return ctx.fail('Field `url` is required for source=url.', 400)
      const gf = await guardedFetch(url, { timeoutMs: 20_000, maxBytes: 20 * 1024 * 1024 })
      if (!gf.ok) return ctx.fail(gf.error, 400)
      const r = await recall.ingestDocument(user, space, {
        filename: url.split('/').pop()?.slice(0, 120) || 'fetched.txt',
        bytes: gf.bytes,
        source: 'fetch',
        mimeType: gf.contentType ?? 'text/plain',
      })
      if ('error' in r) return ctx.fail(String(r.error), 400)
      const doc = r as import('@/lib/fusion/recall').KnowledgeDoc
      return ctx.ok({ document: doc })
    }

    if (source === 'file') {
      const { findFileById, resolveFileBotToken, resolveFileBotApiBaseUrl } = await import('@/lib/data-store')
      const { downloadDocumentBytes } = await import('@/lib/telegram')
      const fileId = String(body.fileId ?? '')
      if (!fileId) return ctx.fail('Field `fileId` is required for source=file.', 400)
      const file = findFileById(user.dbUserId, fileId)
      if (!file) return ctx.fail('Stored file not found.', 404)
      const bytes = await downloadDocumentBytes(file.telegramFileId, resolveFileBotToken(file), resolveFileBotApiBaseUrl(file))
      if (bytes === null) return ctx.fail('The stored bytes could not be read from storage.', 502)
      const r = await recall.ingestDocument(user, space, {
        filename: file.fileName,
        bytes,
        source: 'existing',
        fileId: file.id,
        mimeType: file.mimeType,
      })
      if ('error' in r) return ctx.fail(String(r.error), 400)
      const doc = r as import('@/lib/fusion/recall').KnowledgeDoc
      return ctx.ok({ document: doc })
    }

    return ctx.fail('Unknown ingest source (use text | url | file).', 400)
  },
})

export const PATCH = withApiHandler({
  operation: 'fusion.recall.documents.rename',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const recall = await import('@/lib/fusion/recall')
    const body = (await req.json().catch(() => ({}))) as { id?: string; name?: string }
    if (!body.id || !body.name) return ctx.fail('Fields `id` and `name` are required.', 400)
    return ctx.ok({ renamed: await recall.renameDocument(user, body.id, body.name) })
  },
})

export const PUT = withApiHandler({
  operation: 'fusion.recall.documents.reindex',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const recall = await import('@/lib/fusion/recall')
    const body = (await req.json().catch(() => ({}))) as { id?: string }
    if (!body.id) return ctx.fail('Field `id` is required.', 400)
    const r = await recall.reindexDocument(user, body.id)
    if ('error' in r) return ctx.fail(String(r.error), 400)
    const doc = r as import('@/lib/fusion/recall').KnowledgeDoc
    return ctx.ok({ document: doc })
  },
})

export const DELETE = withApiHandler({
  operation: 'fusion.recall.documents.delete',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const recall = await import('@/lib/fusion/recall')
    const id = req.nextUrl.searchParams.get('id') ?? ''
    if (!id) return ctx.fail('Query parameter `id` is required.', 400)
    return ctx.ok({ deleted: await recall.deleteDocument(user, id) })
  },
})
