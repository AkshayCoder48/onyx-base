import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { findUserByDbId } from '@/lib/data-store'

export const runtime = 'nodejs'

/**
 * GET /api/auth/whoami
 * Auth: Bearer kv_live_xxx
 *
 * Returns the identity of the currently authenticated developer. Used by the
 * dashboard to rehydrate a session from localStorage on page load.
 */
async function GET_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const dbUser = findUserByDbId(user.dbUserId)
  return ok({
    userId: user.userId,
    name: dbUser?.name ?? null,
    plan: dbUser?.plan ?? 'unlimited',
    apiKeyName: user.apiKeyName,
    isAdmin: user.isAdmin,
  })
}

export const GET = withAccount(GET_handler)
