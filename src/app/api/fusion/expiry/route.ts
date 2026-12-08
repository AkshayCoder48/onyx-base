import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET    /api/fusion/expiry — items with active expiry (?history=1 for all states).
 * POST   /api/fusion/expiry — set/clear expiry { fileId, ttlMinutes } (ttlMinutes null clears).
 */
export const GET = withApiHandler({
  operation: 'fusion.expiry.list',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { listExpiringItems, expiryHistory } = await import('@/lib/fusion/tools')
    if (req.nextUrl.searchParams.get('history') === '1') {
      return ctx.ok({ history: await expiryHistory(user) })
    }
    return ctx.ok({ expiring: await listExpiringItems(user) })
  },
})

export const POST = withApiHandler({
  operation: 'fusion.expiry.set',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { setFileExpiry } = await import('@/lib/fusion/tools')
    const body = (await req.json().catch(() => ({}))) as { fileId?: string; ttlMinutes?: number | null }
    if (!body.fileId) return ctx.fail('Field `fileId` is required.', 400)
    const r = await setFileExpiry(user, body.fileId, body.ttlMinutes ?? null)
    if ('error' in r) return ctx.fail(String(r.error), 404)
    return ctx.ok({ ...r })
  },
})
