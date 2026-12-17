import { withApiHandler } from '@/lib/with-api-handler'
import { listDocuments, getDocument, deleteDocument, getSpace } from '@/lib/fusion/recall'
import { resolveRecallUser } from '../spaces/route'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/recall/documents?space=<id> — list documents (optionally scoped).
 * GET /api/recall/documents?id=<id> — get a single document with its chunks.
 * Same auth surface as /api/recall/spaces (Bearer key or read share token).
 */
export const GET = withApiHandler({
  operation: 'recall.documents.list',
  requireAuth: false,
  handler: async (req, ctx) => {
    const user = await resolveRecallUser(req, 'read')
    if (!user.ok) return ctx.fail(user.error, user.status)

    const id = req.nextUrl.searchParams.get('id')
    if (id) {
      const doc = await getDocument(user.user, id)
      if (!doc) return ctx.fail('Document not found.', 404)
      const { FUSION_COLLECTIONS, listRecords } = await import('@/lib/fusion/records')
      const chunks = (await listRecords<import('@/lib/fusion/recall').KnowledgeChunk>(user.user, FUSION_COLLECTIONS.recallChunks))
        .filter((c) => c.value.docId === id)
        .sort((a, b) => a.value.index - b.value.index)
        .map((c) => ({
          id: c.value.id,
          index: c.value.index,
          heading: c.value.heading,
          page: c.value.page,
          content: c.value.content,
          bytes: Buffer.byteLength(c.value.content, 'utf-8'),
        }))
      return ctx.ok({ document: doc, chunks })
    }

    const spaceId = req.nextUrl.searchParams.get('space') ?? req.nextUrl.searchParams.get('spaceId') ?? undefined
    const docs = await listDocuments(user.user, spaceId)
    return ctx.ok({
      documents: docs.map((d) => ({
        id: d.id,
        spaceId: d.spaceId,
        filename: d.filename,
        status: d.status,
        statusNote: d.statusNote,
        pages: d.pages,
        chunkCount: d.chunkCount,
        bytes: d.bytes,
        source: d.source,
        createdAt: d.createdAt,
        indexedAt: d.indexedAt,
        error: d.error,
      })),
    })
  },
})

/** POST /api/recall/documents — ingest a document (write). */
export const POST = withApiHandler({
  operation: 'recall.documents.create',
  requireAuth: false,
  handler: async (req, ctx) => {
    const user = await resolveRecallUser(req, 'write')
    if (!user.ok) return ctx.fail(user.error, user.status)
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const spaceId = String(body.spaceId ?? body.space_id ?? body.space ?? '')
    const space = await getSpace(user.user, spaceId)
    if (!space) return ctx.fail('Space not found.', 404)

    const { ingestDocument } = await import('@/lib/fusion/recall')
    const source = String(body.source ?? (body.fileId ? 'file' : body.url ? 'url' : 'text'))

    if (source === 'file') {
      const fileId = String(body.fileId ?? '')
      if (!fileId) return ctx.fail('Field `fileId` is required for source=file.', 400)
      const { findFileById } = await import('@/lib/data-store')
      const { downloadFileRecordBytes } = await import('@/lib/file-stream')
      const file = findFileById(user.user.dbUserId, fileId)
      if (!file) return ctx.fail('Stored file not found.', 404)
      const bytes = await downloadFileRecordBytes(file)
      if (bytes === null) return ctx.fail('The stored bytes could not be read from storage.', 502)
      const r = await ingestDocument(user.user, space, {
        filename: file.fileName,
        bytes,
        source: 'existing',
        fileId: file.id,
        mimeType: file.mimeType,
      })
      if ('error' in r) return ctx.fail(String(r.error), 400)
      return ctx.ok({ document: r })
    }

    if (source === 'url') {
      const { guardedFetch } = await import('@/lib/fusion/ssrf')
      const url = String(body.url ?? '')
      if (!url) return ctx.fail('Field `url` is required for source=url.', 400)
      const gf = await guardedFetch(url, { timeoutMs: 20_000, maxBytes: 20 * 1024 * 1024 })
      if (!gf.ok) return ctx.fail(gf.error, 400)
      const r = await ingestDocument(user.user, space, {
        filename: url.split('/').pop()?.slice(0, 120) || 'fetched.txt',
        bytes: gf.bytes,
        source: 'fetch',
        mimeType: gf.contentType ?? 'text/plain',
      })
      if ('error' in r) return ctx.fail(String(r.error), 400)
      return ctx.ok({ document: r })
    }

    const text = String(body.text ?? body.content ?? '')
    if (!text.trim()) return ctx.fail('Document text is empty.', 400)
    const r = await ingestDocument(user.user, space, {
      filename: String(body.filename ?? body.title ?? body.name ?? 'document.txt'),
      text,
      source: 'paste',
    })
    if ('error' in r) return ctx.fail(String(r.error), 400)
    const doc = r as import('@/lib/fusion/recall').KnowledgeDoc
    return ctx.ok({ document: doc })
  },
})

/** DELETE /api/recall/documents?id= — remove a document + its index. */
export const DELETE = withApiHandler({
  operation: 'recall.documents.delete',
  requireAuth: false,
  handler: async (req, ctx) => {
    const user = await resolveRecallUser(req, 'delete')
    if (!user.ok) return ctx.fail(user.error, user.status)
    const id = req.nextUrl.searchParams.get('id') ?? ''
    const ok = await deleteDocument(user.user, id)
    return ctx.ok({ deleted: ok })
  },
})
