import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, ok, fail } from '@/lib/auth'
import { findFileByIdWithRehydrate, resolveFileBotToken, resolveFileBotApiBaseUrl, markFileLinkRevoked } from '@/lib/data-store'
import { invalidateCachedFileUrl } from '@/lib/telegram'
import { logAction } from '@/lib/kv'

export const runtime = 'nodejs'

/**
 * POST /v1/files/[id]/revoke — REST equivalent of /api/files/[id]/revoke.
 *
 * Drops the cached Telegram URL and marks the file's link as revoked. The
 * next /link call will mint a brand-new URL from Telegram.
 *
 * Auth: `Authorization: Bearer kv_live_…` (owner only).
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const z = authorize(user, req, { scope: 'files' })
  if (!z.ok) return authorizeFailResponse(z)

  const { id } = await params
  // Converged lookup — a recently-created file must be revocable anywhere.
  const file = await findFileByIdWithRehydrate(user.dbUserId, user.userId, id)
  if (!file) return fail('File not found.', 404)

  // botApiBaseUrl must be passed: the cache key is a (token, backend)
  // fingerprint — omitting it silently missed custom/local-Bot-API entries.
  invalidateCachedFileUrl(file.telegramFileId, resolveFileBotToken(file), resolveFileBotApiBaseUrl(file))
  const updated = markFileLinkRevoked(user.dbUserId, id)

  await logAction(user, 'file.revoke', undefined, `${file.fileName}`, 'api')

  return ok({
    revoked: true,
    id,
    linkRevokedAt: updated?.linkRevokedAt ?? null,
    note: 'Cached download URL dropped. The next /link call mints a fresh URL from Telegram.',
  })
}
