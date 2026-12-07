import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 300

/**
 * POST /api/fusion/compress — create a ZIP from stored files.
 * Body: { fileIds: string[], name?, toBucket? } — pure-TS deflate.
 * GET  /api/fusion/compress?fileId=<id> — list an archive's entries.
 * PUT  /api/fusion/compress — extract an archive into stored files.
 */
export const POST = withApiHandler({
  operation: 'fusion.compress.create',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const body = (await req.json().catch(() => ({}))) as { fileIds?: string[]; name?: string; toBucket?: string }
    const { compressFiles } = await import('@/lib/fusion/files')
    const ids = Array.isArray(body.fileIds) ? body.fileIds : []
    const r = await compressFiles(user, ids, {
      toBucket: body.toBucket ?? null,
      name: body.name ?? undefined,
    })
    if (!r.ok) return ctx.fail(String(r.error), 400)
    return ctx.ok({ archive: { fileId: r.fileId, entries: r.entries, bytes: r.bytes } })
  },
})

export const GET = withApiHandler({
  operation: 'fusion.compress.list',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { listArchive } = await import('@/lib/fusion/files')
    const fileId = req.nextUrl.searchParams.get('fileId') ?? req.nextUrl.searchParams.get('id') ?? ''
    if (!fileId) return ctx.fail('Query parameter `fileId` is required.', 400)
    const r = await listArchive(user, fileId)
    if ('error' in r) return ctx.fail(String(r.error), 400)
    return ctx.ok({ ...r })
  },
})

export const PUT = withApiHandler({
  operation: 'fusion.compress.extract',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const body = (await req.json().catch(() => ({}))) as { fileId?: string; toBucket?: string; select?: string[] }
    const { extractArchive } = await import('@/lib/fusion/files')
    if (!body.fileId) return ctx.fail('Field `fileId` is required.', 400)
    const r = await extractArchive(user, body.fileId, {
      toBucket: body.toBucket ?? null,
      select: Array.isArray(body.select) ? body.select : undefined,
    })
    if (!r.ok) return ctx.fail(String(r.error), 400)
    return ctx.ok({ created: r.created, skipped: r.skipped })
  },
})
