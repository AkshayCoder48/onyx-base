import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 120

/**
 * POST /api/fusion/chronicle — register a new version of a file.
 * multipart/form-data: file (required), fileId (required), label?
 * GET  /api/fusion/chronicle?fileId= — list the version chain.
 * PUT  /api/fusion/chronicle — restore a version { versionId }.
 * DELETE /api/fusion/chronicle?versionId= — drop an old (non-current) version.
 */
export const GET = withApiHandler({
  operation: 'fusion.chronicle.list',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { listFileVersions } = await import('@/lib/fusion/tools')
    const fileId = req.nextUrl.searchParams.get('fileId') ?? req.nextUrl.searchParams.get('id') ?? ''
    if (!fileId) return ctx.fail('Query parameter `fileId` is required.', 400)
    return ctx.ok({ versions: await listFileVersions(user, fileId) })
  },
})

export const POST = withApiHandler({
  operation: 'fusion.chronicle.uploadVersion',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { uploadFileVersion } = await import('@/lib/fusion/tools')
    const form = await req.formData().catch(() => null)
    if (!form) return ctx.fail('multipart/form-data body required (file + fileId).', 400)
    const file = form.get('file')
    const fileId = String(form.get('fileId') ?? '')
    const label = form.get('label') !== null ? String(form.get('label')) : null
    if (!(file instanceof File)) return ctx.fail('Multipart field `file` is required.', 400)
    if (!fileId) return ctx.fail('Multipart field `fileId` is required.', 400)
    const r = await uploadFileVersion(user, fileId, {
      file: new Blob([await file.arrayBuffer()], { type: file.type }),
      label,
    })
    if (!r.ok) return ctx.fail(String(r.error), 400)
    return ctx.ok({ version: r.version })
  },
})

export const PUT = withApiHandler({
  operation: 'fusion.chronicle.restore',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { restoreFileVersion } = await import('@/lib/fusion/tools')
    const body = (await req.json().catch(() => ({}))) as { versionId?: string }
    if (!body.versionId) return ctx.fail('Field `versionId` is required.', 400)
    const r = await restoreFileVersion(user, body.versionId)
    if (!r.ok) return ctx.fail(String(r.error), 400)
    return ctx.ok({ restored: true })
  },
})

export const DELETE = withApiHandler({
  operation: 'fusion.chronicle.deleteVersion',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { deleteFileVersion } = await import('@/lib/fusion/tools')
    const versionId = req.nextUrl.searchParams.get('versionId') ?? ''
    if (!versionId) return ctx.fail('Query parameter `versionId` is required.', 400)
    return ctx.ok({ deleted: await deleteFileVersion(user, versionId) })
  },
})
