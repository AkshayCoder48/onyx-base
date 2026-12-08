import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/fusion/inspector?fileId=<id>&maxBytes=<n>
 *
 * Read a stored file's text (bounded) + validate JSON/CSV/XML/YAML.
 */
export const GET = withApiHandler({
  operation: 'fusion.inspector.inspect',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { inspectFile } = await import('@/lib/fusion/tools')
    const p = req.nextUrl.searchParams
    const fileId = p.get('fileId') ?? p.get('id') ?? ''
    if (!fileId) return ctx.fail('Query parameter `fileId` is required.', 400)
    const r = await inspectFile(user, fileId, {
      maxBytes: p.get('maxBytes') !== null ? Number(p.get('maxBytes')) : undefined,
    })
    if ('error' in r) return ctx.fail(String(r.error), 400)
    return ctx.ok({ ...r })
  },
})

/** POST /api/fusion/inspector — same with a JSON body. */
export const POST = withApiHandler({
  operation: 'fusion.inspector.inspectPost',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const body = (await req.json().catch(() => ({}))) as { fileId?: string; maxBytes?: number }
    const { inspectFile } = await import('@/lib/fusion/tools')
    if (!body.fileId) return ctx.fail('Field `fileId` is required.', 400)
    const r = await inspectFile(user, body.fileId, {
      maxBytes: body.maxBytes !== undefined ? Number(body.maxBytes) : undefined,
    })
    if ('error' in r) return ctx.fail(String(r.error), 400)
    return ctx.ok({ ...r })
  },
})
