import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/fusion/inbox — the universal file inbox: one live view over every
 * incoming source (uploads, fetch, alchemy, compress, telegram), newest first.
 *   ?source=upload|telegram|fetch|alchemy|compress & ?bucket= & ?q= & ?limit= & ?offset=
 */
export const GET = withApiHandler({
  operation: 'fusion.inbox.list',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { inbox } = await import('@/lib/fusion/files')
    const p = req.nextUrl.searchParams
    const source = p.get('source')
    const r = inbox(user, {
      source: source === 'upload' || source === 'telegram' || source === 'fetch' || source === 'alchemy' || source === 'compress' ? source : undefined,
      bucket: p.get('bucket') ?? undefined,
      q: p.get('q') ?? undefined,
      limit: p.get('limit') !== null ? Number(p.get('limit')) : undefined,
      offset: p.get('offset') !== null ? Number(p.get('offset')) : undefined,
    })
    return ctx.ok({ ...r })
  },
})
