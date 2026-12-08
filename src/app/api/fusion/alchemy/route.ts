import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 120

/**
 * POST /api/fusion/alchemy — transform a stored file.
 * Body: { fileId, kind: 'json-format'|'text-extract'|'checksum', toBucket? }
 * Image resize/compress is refused honestly (no native codec bundled).
 */
export const POST = withApiHandler({
  operation: 'fusion.alchemy.transform',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const body = (await req.json().catch(() => ({}))) as { fileId?: string; kind?: string; toBucket?: string }
    const { alchemyTransform } = await import('@/lib/fusion/tools')
    const kind = String(body.kind ?? 'checksum') as 'resize' | 'compress' | 'json-format' | 'text-extract' | 'checksum'
    const r = await alchemyTransform(user, String(body.fileId ?? ''), { kind }, {
      toBucket: body.toBucket ?? null,
    })
    if (!r.ok) return ctx.fail(String(r.error), 400)
    return ctx.ok({ newFileId: r.newFileId, note: r.note })
  },
})
