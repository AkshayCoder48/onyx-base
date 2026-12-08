import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 120

/**
 * GET    /api/fusion/snapshot — list snapshots (?collection=).
 * POST   /api/fusion/snapshot — create { collection, note? }.
 * PUT    /api/fusion/snapshot — restore { id } (integrity-checked).
 * PATCH  /api/fusion/snapshot — rename/note { id, note }.
 * DELETE /api/fusion/snapshot?id= — delete.
 */
export const GET = withApiHandler({
  operation: 'fusion.snapshot.list',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { listSnapshots } = await import('@/lib/fusion/tools')
    return ctx.ok({ snapshots: await listSnapshots(user, req.nextUrl.searchParams.get('collection') ?? undefined) })
  },
})

export const POST = withApiHandler({
  operation: 'fusion.snapshot.create',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { createSnapshot } = await import('@/lib/fusion/tools')
    const body = (await req.json().catch(() => ({}))) as { collection?: string; note?: string }
    if (!body.collection) return ctx.fail('Field `collection` is required.', 400)
    const snap = await createSnapshot(user, body.collection, body.note)
    return ctx.ok({ snapshot: { id: snap.id, collection: snap.collection, keyCount: snap.keyCount, bytes: snap.bytes, createdAt: snap.createdAt, contentSha: snap.contentSha } })
  },
})

export const PUT = withApiHandler({
  operation: 'fusion.snapshot.restore',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { restoreSnapshot } = await import('@/lib/fusion/tools')
    const body = (await req.json().catch(() => ({}))) as { id?: string }
    if (!body.id) return ctx.fail('Field `id` is required.', 400)
    const r = await restoreSnapshot(user, body.id)
    if ('error' in r) return ctx.fail(String(r.error), 400)
    return ctx.ok({ ...r })
  },
})

export const PATCH = withApiHandler({
  operation: 'fusion.snapshot.rename',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { renameSnapshot } = await import('@/lib/fusion/tools')
    const body = (await req.json().catch(() => ({}))) as { id?: string; note?: string }
    if (!body.id) return ctx.fail('Field `id` is required.', 400)
    return ctx.ok({ renamed: await renameSnapshot(user, body.id, body.note ?? '') })
  },
})

export const DELETE = withApiHandler({
  operation: 'fusion.snapshot.delete',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { deleteSnapshot } = await import('@/lib/fusion/tools')
    const id = req.nextUrl.searchParams.get('id') ?? ''
    if (!id) return ctx.fail('Query parameter `id` is required.', 400)
    return ctx.ok({ deleted: await deleteSnapshot(user, id) })
  },
})
