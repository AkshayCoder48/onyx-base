import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST   /api/fusion/share — create a share link.
 *   { targetKind: 'file'|'paste', targetId, mode?: 'public'|'password'|'preview-only'|'download-only',
 *     password?, ttlMinutes?, maxDownloads? }
 * GET    /api/fusion/share — list links (?targetKind=&targetId=).
 * DELETE /api/fusion/share?id= — delete (hard).
 * PUT    /api/fusion/share — revoke { id } (reversible state, keeps the row).
 */
export const POST = withApiHandler({
  operation: 'fusion.share.create',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const share = await import('@/lib/fusion/share')
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const targetKind = String(body.targetKind ?? 'file') === 'paste' ? 'paste' : 'file'
    if (!body.targetId) return ctx.fail('Field `targetId` is required.', 400)
    const mode = ['public', 'password', 'preview-only', 'download-only'].includes(String(body.mode))
      ? (String(body.mode) as 'public' | 'password' | 'preview-only' | 'download-only')
      : 'public'
    const link = await share.createShareLink(user, {
      target: { kind: targetKind, id: String(body.targetId) },
      mode,
      password: body.password ? String(body.password) : null,
      ttlMinutes: body.ttlMinutes !== undefined ? Number(body.ttlMinutes) : null,
      maxDownloads: body.maxDownloads !== undefined ? Number(body.maxDownloads) : null,
    })
    return ctx.ok({ link: share.shareView(link) })
  },
})

export const GET = withApiHandler({
  operation: 'fusion.share.list',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const share = await import('@/lib/fusion/share')
    const p = req.nextUrl.searchParams
    const tk = p.get('targetKind')
    const targetKind = tk === 'paste' || tk === 'file' ? tk : undefined
    const links = await share.listShareLinks(user, targetKind, p.get('targetId') ?? undefined)
    return ctx.ok({ links })
  },
})

export const PUT = withApiHandler({
  operation: 'fusion.share.revoke',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const share = await import('@/lib/fusion/share')
    const body = (await req.json().catch(() => ({}))) as { id?: string }
    if (!body.id) return ctx.fail('Field `id` is required.', 400)
    return ctx.ok({ revoked: await share.revokeShareLink(user, body.id) })
  },
})

export const DELETE = withApiHandler({
  operation: 'fusion.share.delete',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const share = await import('@/lib/fusion/share')
    const id = req.nextUrl.searchParams.get('id') ?? ''
    if (!id) return ctx.fail('Query parameter `id` is required.', 400)
    return ctx.ok({ deleted: await share.deleteShareLink(user, id) })
  },
})
