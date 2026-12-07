import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 120

/**
 * GET    /api/fusion/recycle — list the bin (?kind=file|key & ?q=).
 * POST   /api/fusion/recycle — soft-delete INTO the bin { fileId } or { collection, key }.
 * PUT    /api/fusion/recycle — restore { id }.
 * DELETE /api/fusion/recycle — purge permanently { id } (destroys the Telegram document too).
 * PATCH  /api/fusion/recycle — sweep retention { } — purge items past their window.
 */
export const GET = withApiHandler({
  operation: 'fusion.recycle.list',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const recycle = await import('@/lib/fusion/recycle')
    const p = req.nextUrl.searchParams
    const kindParam = p.get('kind')
    const kind = kindParam === 'file' || kindParam === 'key' ? kindParam : undefined
    return ctx.ok({ items: await recycle.listRecycle(user, { kind, q: p.get('q') ?? undefined }) })
  },
})

export const POST = withApiHandler({
  operation: 'fusion.recycle.bin',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const recycle = await import('@/lib/fusion/recycle')
    const body = (await req.json().catch(() => ({}))) as { fileId?: string; collection?: string; key?: string }
    if (body.fileId) {
      const r = await recycle.recycleFile(user, body.fileId)
      if (!r.ok) return ctx.fail(String(r.error), 404)
      return ctx.ok({ recycled: true })
    }
    if (body.collection && body.key) {
      const r = await recycle.recycleKey(user, body.collection, body.key)
      if (!r.ok) return ctx.fail(String(r.error), 404)
      return ctx.ok({ recycled: true })
    }
    return ctx.fail('Provide `fileId` or `collection`+`key`.', 400)
  },
})

export const PUT = withApiHandler({
  operation: 'fusion.recycle.restore',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const recycle = await import('@/lib/fusion/recycle')
    const body = (await req.json().catch(() => ({}))) as { id?: string }
    if (!body.id) return ctx.fail('Field `id` is required.', 400)
    const r = await recycle.restoreRecycleItem(user, body.id)
    if (!r.ok) return ctx.fail(String(r.error), 400)
    return ctx.ok({ restored: r.restored })
  },
})

export const DELETE = withApiHandler({
  operation: 'fusion.recycle.purge',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const recycle = await import('@/lib/fusion/recycle')
    const id = req.nextUrl.searchParams.get('id') ?? ''
    if (!id) return ctx.fail('Query parameter `id` is required.', 400)
    const r = await recycle.purgeRecycleItem(user, id)
    if (!r.ok) return ctx.fail(String(r.error), 400)
    return ctx.ok({ purged: true })
  },
})

export const PATCH = withApiHandler({
  operation: 'fusion.recycle.sweep',
  handler: async (_req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const recycle = await import('@/lib/fusion/recycle')
    return ctx.ok({ purged: await recycle.sweepRecycle(user) })
  },
})
