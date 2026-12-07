import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 120

/**
 * POST /api/fusion/transfer — move/copy files between buckets (metadata-only).
 * Body: { fileIds: string[], toBucket, op: 'move'|'copy' }
 * GET  /api/fusion/transfer — the operation journal.
 */
export const POST = withApiHandler({
  operation: 'fusion.transfer.run',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const body = (await req.json().catch(() => ({}))) as { fileIds?: string[]; toBucket?: string; op?: string }
    const { transferFiles } = await import('@/lib/fusion/tools')
    const ids = Array.isArray(body.fileIds) ? body.fileIds : []
    if (!body.toBucket) return ctx.fail('Field `toBucket` is required.', 400)
    const r = await transferFiles(user, {
      fileIds: ids,
      toBucket: body.toBucket,
      op: body.op === 'copy' ? 'copy' : 'move',
    })
    if ('error' in r) return ctx.fail(String(r.error), 400)
    return ctx.ok({ job: r })
  },
})

export const GET = withApiHandler({
  operation: 'fusion.transfer.history',
  handler: async (_req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { listTransfers } = await import('@/lib/fusion/tools')
    return ctx.ok({ jobs: await listTransfers(user) })
  },
})
