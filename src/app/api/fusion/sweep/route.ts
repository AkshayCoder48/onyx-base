import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 300

/**
 * POST /api/fusion/sweep — duplicate detection over stored files.
 * Body: { bucket? } (optional filter)
 * Deletes NOTHING: the report groups duplicates by SHA-256 content hash;
 * deletion always requires explicit confirmation elsewhere.
 */
export const POST = withApiHandler({
  operation: 'fusion.sweep.scan',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const body = (await req.json().catch(() => ({}))) as { bucket?: string }
    const { sweepDuplicates } = await import('@/lib/fusion/tools')
    const r = await sweepDuplicates(user, { bucket: body.bucket ?? undefined })
    return ctx.ok({ ...r, note: 'Duplicate deletion always requires explicit confirmation — nothing is auto-deleted.' })
  },
})

/** GET /api/fusion/sweep — same scan via query (?bucket=). */
export const GET = withApiHandler({
  operation: 'fusion.sweep.scanGet',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { sweepDuplicates } = await import('@/lib/fusion/tools')
    const bucket = req.nextUrl.searchParams.get('bucket') ?? undefined
    const r = await sweepDuplicates(user, { bucket })
    return ctx.ok({ ...r, note: 'Duplicate deletion always requires explicit confirmation — nothing is auto-deleted.' })
  },
})
