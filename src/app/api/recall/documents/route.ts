import { withApiHandler } from '@/lib/with-api-handler'
import { listDocuments, deleteDocument, getSpace } from '@/lib/fusion/recall'
import { resolveRecallUser } from '../spaces/route'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/recall/documents?space=<id> — list documents (optionally scoped).
 * Same auth surface as /api/recall/spaces (Bearer key or read share token).
 */
export const GET = withApiHandler({
  operation: 'recall.documents.list',
  requireAuth: false,
  handler: async (req, ctx) => {
    const user = await resolveRecallUser(req, 'read')
    if (!user.ok) return ctx.fail(user.error, user.status)
    const spaceId = req.nextUrl.searchParams.get('space') ?? undefined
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
    const body = (await req.json().catch(() => ({}))) as { spaceId?: string; filename?: string; text?: string }
    const space = await getSpace(user.user, String(body.spaceId ?? ''))
    if (!space) return ctx.fail('Space not found.', 404)
    const { ingestDocument } = await import('@/lib/fusion/recall')
    const r = await ingestDocument(user.user, space, {
      filename: String(body.filename ?? 'document.txt'),
      text: String(body.text ?? ''),
      source: 'paste',
    })
    if ('error' in r) return ctx.fail(String(r.error), 400)
    const doc = r as import('@/lib/fusion/recall').KnowledgeDoc
    return ctx.ok({ document: { id: doc.id, status: doc.status, chunkCount: doc.chunkCount } })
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
