import { withApiHandler } from '@/lib/with-api-handler'
import { getSpace, searchKnowledge } from '@/lib/fusion/recall'
import { resolveRecallUser } from '../spaces/route'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/recall/search — the AI-agent retrieval endpoint.
 *
 * Body:
 *   { "space_id": "space_123", "query": "How does auth work?", "limit": 5,
 *     "search_mode": "hybrid" | "keyword" }
 *
 * Response:
 *   { results: [ { document_id, filename, content, score, page, heading,
 *                  chunk_id } ] }
 *
 * Every result carries full source metadata so the calling AI can cite
 * "authentication.md, Page 4". Page numbers are only present when the
 * source document had real page information (never fabricated).
 */
export const POST = withApiHandler({
  operation: 'recall.search',
  requireAuth: false,
  handler: async (req, ctx) => {
    const user = await resolveRecallUser(req, 'read')
    if (!user.ok) return ctx.fail(user.error, user.status)
    const body = (await req.json().catch(() => ({}))) as {
      space_id?: string
      spaceId?: string
      query?: string
      limit?: number
      search_mode?: string
    }
    const spaceId = body.space_id ?? body.spaceId ?? ''
    const query = String(body.query ?? '').trim()
    if (!query) return ctx.fail('Field "query" is required.', 400)
    const space = await getSpace(user.user, spaceId)
    if (!space) return ctx.fail('Knowledge space not found.', 404)
    const r = await searchKnowledge(user.user, space, {
      query,
      limit: body.limit,
      mode: body.search_mode === 'hybrid' ? 'hybrid' : body.search_mode === 'keyword' ? 'keyword' : undefined,
    })
    // The PRD's response contract: results[] with snake_case source fields.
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
      limit: r.results.length,
    })
  },
})
