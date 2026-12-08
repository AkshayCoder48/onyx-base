import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET  /api/fusion/diff?collection=&a=<key>&b=<key> — line + JSON diff of two keys.
 * GET  /api/fusion/diff?collection=&a=<key> — diff a key against its last version (self).
 * POST /api/fusion/diff — snapshot-vs-snapshot comparison { a, b }.
 */
export const GET = withApiHandler({
  operation: 'fusion.diff.keys',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const p = req.nextUrl.searchParams
    const collection = p.get('collection') ?? 'default'
    const a = p.get('a') ?? ''
    if (!a) return ctx.fail('Query parameters `collection` and `a` are required.', 400)
    const { diffKeys } = await import('@/lib/fusion/tools')
    const r = await diffKeys(user, collection, a, p.get('b') ?? undefined)
    if ('error' in r) return ctx.fail(String(r.error), 404)
    return ctx.ok({ ...r })
  },
})

export const POST = withApiHandler({
  operation: 'fusion.diff.snapshots',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const body = (await req.json().catch(() => ({}))) as { a?: string; b?: string }
    const { compareSnapshots } = await import('@/lib/fusion/tools')
    if (!body.a || !body.b) return ctx.fail('Fields `a` and `b` (snapshot ids) are required.', 400)
    const r = await compareSnapshots(user, body.a, body.b)
    if ('error' in r) return ctx.fail(String(r.error), 404)
    return ctx.ok({ ...r })
  },
})
