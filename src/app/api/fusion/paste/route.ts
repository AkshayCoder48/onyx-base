import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET  /api/fusion/paste — list the owner's snippets.
 * POST /api/fusion/paste — create { title?, language?, content, isPublic?, ttlMinutes? }.
 * GET  /api/fusion/paste?id= — read one snippet (content included).
 * PUT  /api/fusion/paste — update fields.
 * DELETE /api/fusion/paste?id= — delete.
 */
export const GET = withApiHandler({
  operation: 'fusion.paste.list',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const paste = await import('@/lib/fusion/paste')
    const id = req.nextUrl.searchParams.get('id')
    if (id) {
      const r = await paste.getPaste(user, id)
      if (!r.ok) return ctx.fail(String(r.error), 404)
      return ctx.ok({ paste: r.paste })
    }
    return ctx.ok({ pastes: await paste.listPastes(user) })
  },
})

export const POST = withApiHandler({
  operation: 'fusion.paste.create',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const body = (await req.json().catch(() => ({}))) as { title?: string; language?: string; content?: string; isPublic?: boolean; ttlMinutes?: number }
    const paste = await import('@/lib/fusion/paste')
    if (body.content === undefined) return ctx.fail('Field `content` is required.', 400)
    const r = await paste.createPaste(user, {
      title: body.title,
      language: body.language,
      content: body.content,
      isPublic: body.isPublic !== false,
      ttlMinutes: body.ttlMinutes ?? null,
    })
    if (!r.ok) return ctx.fail(String(r.error), 400)
    return ctx.ok({ paste: { id: r.paste.id, slug: r.paste.slug, title: r.paste.title, bytes: Buffer.byteLength(r.paste.content, 'utf-8') } })
  },
})

export const PUT = withApiHandler({
  operation: 'fusion.paste.update',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const body = (await req.json().catch(() => ({}))) as { id?: string; title?: string; language?: string; content?: string; isPublic?: boolean; ttlMinutes?: number }
    const paste = await import('@/lib/fusion/paste')
    if (!body.id) return ctx.fail('Field `id` is required.', 400)
    const r = await paste.updatePaste(user, body.id, {
      title: body.title,
      language: body.language,
      content: body.content,
      isPublic: body.isPublic,
      ttlMinutes: body.ttlMinutes,
    })
    if (!r.ok) return ctx.fail(String(r.error), 400)
    return ctx.ok({ paste: paste.makePasteView(r.paste) })
  },
})

export const DELETE = withApiHandler({
  operation: 'fusion.paste.delete',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const paste = await import('@/lib/fusion/paste')
    const id = req.nextUrl.searchParams.get('id') ?? ''
    if (!id) return ctx.fail('Query parameter `id` is required.', 400)
    return ctx.ok({ deleted: await paste.deletePaste(user, id) })
  },
})
