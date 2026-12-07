import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/fusion/host — serve a stored file as a static asset.
 *   { fileId, path?, cacheControl?, corsOrigin? }
 *   The public URL pattern is /host/<path> — served with the configured
 *   cache-control + CORS; HTML is refused (stored-XSS guard).
 * GET  /api/fusion/host — list hosted assets.
 * DELETE /api/fusion/host?fileId= — unhost.
 */
export const POST = withApiHandler({
  operation: 'fusion.host.enable',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const files = await import('@/lib/fusion/files')
    const body = (await req.json().catch(() => ({}))) as { fileId?: string; path?: string; cacheControl?: string; corsOrigin?: string }
    if (!body.fileId) return ctx.fail('Field `fileId` is required.', 400)
    const r = await files.hostFile(user, body.fileId, {
      path: body.path,
      cacheControl: body.cacheControl,
      corsOrigin: body.corsOrigin,
    })
    if ('error' in r) return ctx.fail(String(r.error), 400)
    return ctx.ok({ config: r })
  },
})

export const GET = withApiHandler({
  operation: 'fusion.host.list',
  handler: async (_req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const files = await import('@/lib/fusion/files')
    return ctx.ok({ hosted: await files.listHosted(user) })
  },
})

export const DELETE = withApiHandler({
  operation: 'fusion.host.disable',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const files = await import('@/lib/fusion/files')
    const fileId = req.nextUrl.searchParams.get('fileId') ?? ''
    if (!fileId) return ctx.fail('Query parameter `fileId` is required.', 400)
    return ctx.ok({ disabled: await files.unhostFile(user, fileId) })
  },
})
