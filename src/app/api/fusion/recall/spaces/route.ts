import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 120

/**
 * GET /api/fusion/recall/spaces — list spaces + per-space counters.
 * GET /api/fusion/recall/spaces?id= — one space detail (config included).
 * POST /api/fusion/recall/spaces — create { name, description?, chunkSize?, chunkOverlap?, searchMode?, retrievalLimit? }.
 * PATCH /api/fusion/recall/spaces — update { id, ...fields }.
 * DELETE /api/fusion/recall/spaces?id= — delete the space + its docs + chunks.
 */
export const GET = withApiHandler({
  operation: 'fusion.recall.spaces.list',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const recall = await import('@/lib/fusion/recall')
    const id = req.nextUrl.searchParams.get('id')
    if (id) {
      const space = await recall.getSpace(user, id)
      if (!space) return ctx.fail('Space not found.', 404)
      return ctx.ok({ space })
    }
    return ctx.ok({ spaces: await recall.listSpaces(user), stats: await recall.recallStats(user) })
  },
})

export const POST = withApiHandler({
  operation: 'fusion.recall.spaces.create',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const recall = await import('@/lib/fusion/recall')
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const r = await recall.createSpace(user, {
      name: String(body.name ?? ''),
      description: body.description ? String(body.description) : undefined,
      chunkSize: body.chunkSize !== undefined ? Number(body.chunkSize) : undefined,
      chunkOverlap: body.chunkOverlap !== undefined ? Number(body.chunkOverlap) : undefined,
      searchMode: body.searchMode === 'hybrid' ? 'hybrid' : 'keyword',
      retrievalLimit: body.retrievalLimit !== undefined ? Number(body.retrievalLimit) : undefined,
    })
    if ('error' in r) return ctx.fail(r.error, 400)
    return ctx.ok({ space: r })
  },
})

export const PATCH = withApiHandler({
  operation: 'fusion.recall.spaces.update',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const recall = await import('@/lib/fusion/recall')
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    if (!body.id) return ctx.fail('Field `id` is required.', 400)
    const r = await recall.updateSpace(user, String(body.id), {
      name: body.name !== undefined ? String(body.name) : undefined,
      description: body.description !== undefined ? String(body.description) : undefined,
      chunkSize: body.chunkSize !== undefined ? Number(body.chunkSize) : undefined,
      chunkOverlap: body.chunkOverlap !== undefined ? Number(body.chunkOverlap) : undefined,
      searchMode: body.searchMode !== undefined ? (body.searchMode === 'hybrid' ? 'hybrid' : 'keyword') : undefined,
      retrievalLimit: body.retrievalLimit !== undefined ? Number(body.retrievalLimit) : undefined,
    })
    if ('error' in r) return ctx.fail(r.error, 400)
    return ctx.ok({ space: r })
  },
})

export const DELETE = withApiHandler({
  operation: 'fusion.recall.spaces.delete',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const recall = await import('@/lib/fusion/recall')
    const id = req.nextUrl.searchParams.get('id') ?? ''
    if (!id) return ctx.fail('Query parameter `id` is required.', 400)
    const r = await recall.deleteSpace(user, id)
    return ctx.ok({ ...r })
  },
})
