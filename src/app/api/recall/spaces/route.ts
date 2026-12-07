import { withApiHandler } from '@/lib/with-api-handler'
import { authenticate } from '@/lib/auth'
import { resolveShareToken, shareTokenAllows } from '@/lib/data-store'
import type { ShareTokenPermission } from '@/lib/data-store'
import { listSpaces, getSpace, searchKnowledge, listDocuments } from '@/lib/fusion/recall'
import type { AuthenticatedUser } from '@/lib/auth'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/recall/spaces — list knowledge spaces.
 *
 * Auth (either):
 *   - Bearer <account API key> → the account's own spaces
 *   - X-Share-Token: <token> with read permission → spaces reachable by the
 *     token (the AI-agent integration: a read-only token scoped to the
 *     account exposes exactly the spaces the agent should see).
 */
export const GET = withApiHandler({
  operation: 'recall.spaces.list',
  requireAuth: false,
  handler: async (req, ctx) => {
    const user = await resolveRecallUser(req, 'read')
    if (!user.ok) return ctx.fail(user.error, user.status)
    const spaces = await listSpaces(user.user)
    // Read-only view: never expose chunk internals through the agent path.
    return ctx.ok({
      spaces: spaces.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        searchMode: s.searchMode,
        documents: s.docCount,
        chunks: s.chunkCount,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      })),
    })
  },
})

/** POST /api/recall/spaces — create a space (write permission needed). */
export const POST = withApiHandler({
  operation: 'recall.spaces.create',
  requireAuth: false,
  handler: async (req, ctx) => {
    const user = await resolveRecallUser(req, 'write')
    if (!user.ok) return ctx.fail(user.error, user.status)
    const body = (await req.json().catch(() => ({}))) as { name?: string; description?: string }
    const { createSpace } = await import('@/lib/fusion/recall')
    const r = await createSpace(user.user, {
      name: String(body.name ?? ''),
      description: body.description,
    })
    if ('error' in r) return ctx.fail(r.error, 400)
    return ctx.ok({ space: { id: r.id, name: r.name } })
  },
})

/** Shared auth: account Bearer key OR share token (permission-checked). */
export async function resolveRecallUser(req: Request, needed: ShareTokenPermission): Promise<{ ok: true; user: AuthenticatedUser } | { ok: false; error: string; status: number }> {
  const auth = req.headers.get('authorization')
  if (auth?.startsWith('Bearer ')) {
    const u = await authenticate(auth).catch(() => null)
    if (u) return { ok: true, user: u }
  }
  const shareToken = req.headers.get('x-share-token')
  if (shareToken) {
    const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || '0.0.0.0'
    const r = await resolveShareToken(shareToken, ip, needed)
    if (r.ok) {
      if (!shareTokenAllows(r.record.permissions, needed)) {
        return { ok: false, error: 'This token does not grant the needed permission.', status: 403 }
      }
      const { findUserByDbId } = await import('@/lib/data-store')
      const owner = findUserByDbId(r.record.userId)
      if (!owner) return { ok: false, error: 'Token owner no longer exists.', status: 404 }
      return {
        ok: true,
        user: { userId: owner.userId, dbUserId: r.record.userId, apiKeyId: 'share-token', apiKeyName: `share-token:${r.record.tokenPrefix}`, isAdmin: false },
      }
    }
    return { ok: false, error: r.reason, status: r.status }
  }
  return { ok: false, error: 'Provide a Bearer API key or X-Share-Token header.', status: 401 }
}
