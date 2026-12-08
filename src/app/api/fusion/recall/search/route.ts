import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET  /api/fusion/recall/search?space=<id>&q=<query>&mode=keyword|hybrid&limit=5
 * POST /api/fusion/recall/search — { spaceId|space, query, mode?, limit? }
 *
 * Results carry document_id, filename, content, score, page (only when the
 * source had pages), heading, chunk_id — full citation metadata.
 */
export const GET = withApiHandler({
  operation: 'fusion.recall.search.get',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const recall = await import('@/lib/fusion/recall')
    const p = req.nextUrl.searchParams
    const spaceId = p.get('space') ?? p.get('spaceId') ?? ''
    const query = (p.get('q') ?? p.get('query') ?? '').trim()
    if (!spaceId) return ctx.fail('Query parameter `space` is required.', 400)
    if (!query) return ctx.fail('Query parameter `q` is required.', 400)
    const space = await recall.getSpace(user, spaceId)
    if (!space) return ctx.fail('Space not found.', 404)
    const mode = p.get('mode')
    const r = await recall.searchKnowledge(user, space, {
      query,
      limit: p.get('limit') !== null ? Number(p.get('limit')) : undefined,
      mode: mode === 'hybrid' || mode === 'keyword' ? mode : undefined,
    })
    return ctx.ok({
      results: r.results.map((hit) => ({
        document_id: hit.documentId,
        filename: hit.filename,
        content: hit.content,
        score: hit.score,
        page: hit.page,
        heading: hit.heading,
        chunk_id: hit.chunkId,
      })),
      mode: r.mode,
    })
  },
})

export const POST = withApiHandler({
  operation: 'fusion.recall.search.post',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const recall = await import('@/lib/fusion/recall')
    const body = (await req.json().catch(() => ({}))) as { spaceId?: string; space?: string; query?: string; mode?: string; limit?: number }
    const spaceId = body.spaceId ?? body.space ?? ''
    const query = String(body.query ?? '').trim()
    if (!spaceId) return ctx.fail('Field `spaceId` is required.', 400)
    if (!query) return ctx.fail('Field `query` is required.', 400)
    const space = await recall.getSpace(user, spaceId)
    if (!space) return ctx.fail('Space not found.', 404)
    const r = await recall.searchKnowledge(user, space, {
      query,
      limit: body.limit,
      mode: body.mode === 'hybrid' || body.mode === 'keyword' ? body.mode : undefined,
    })
    return ctx.ok({
      results: r.results.map((hit) => ({
        document_id: hit.documentId,
        filename: hit.filename,
        content: hit.content,
        score: hit.score,
        page: hit.page,
        heading: hit.heading,
        chunk_id: hit.chunkId,
      })),
      mode: r.mode,
    })
  },
})
