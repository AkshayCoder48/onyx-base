import { NextRequest } from 'next/server'
import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/fusion/scout?q=<query>&kinds=key,file,paste,knowledge&collection=&bucket=&since=&limit=&offset=
 *
 * Unified search across collections, keys, file names, snippets and
 * knowledge documents. `kinds` is a comma-separated filter.
 */
export const GET = withApiHandler({
  operation: 'fusion.scout.search',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { scout } = await import('@/lib/fusion/files')
    const p = req.nextUrl.searchParams
    const kindsRaw = p.get('kinds')
    const kinds = kindsRaw ? (kindsRaw.split(',').map((k) => k.trim()).filter(Boolean) as never) : undefined
    const r = await scout(user, {
      q: p.get('q') ?? '',
      kind: kinds,
      collection: p.get('collection') ?? undefined,
      bucket: p.get('bucket') ?? undefined,
      since: p.get('since') ?? undefined,
      limit: p.get('limit') !== null ? Number(p.get('limit')) : undefined,
      offset: p.get('offset') !== null ? Number(p.get('offset')) : undefined,
    })
    if (!r.total && !r.hits.length && !(p.get('q') ?? '').trim()) {
      return ctx.fail('Query parameter `q` is required.', 400)
    }
    return ctx.ok({ ...r })
  },
})

/** GET /api/fusion/scout?recent=1 — the user's recent searches. */
export const POST = withApiHandler({
  operation: 'fusion.scout.recent',
  handler: async (_req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { recentSearches } = await import('@/lib/fusion/files')
    return ctx.ok({ recent: await recentSearches(user) })
  },
})
