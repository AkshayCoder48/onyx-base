import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, ok } from '@/lib/auth'
import { countRecords, countCollections } from '@/lib/data-store'
import { pingTelegram } from '@/lib/mtproto/files'

export const runtime = 'nodejs'

/**
 * GET /v1/health
 * Auth: Authorization: Bearer kv_live_xxx
 *
 * Returns service + storage status for the authenticated developer.
 */
async function GET_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const z = authorize(user, req, { scope: 'read' })
  if (!z.ok) return authorizeFailResponse(z)

  const [recordCount, collectionCount, telegram] = await Promise.all([
    Promise.resolve(countRecords(user.dbUserId)),
    Promise.resolve(countCollections(user.dbUserId)),
    pingTelegram(),
  ])

  return ok({
    status: 'ok',
    commit: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
    user: user.userId,
    storage: {
      engine: 'mtproto-saved-messages',
      records: recordCount,
      collections: collectionCount,
    },
    telegram: {
      configured: telegram.ok,
      reachable: telegram.ok,
      latencyMs: telegram.latencyMs,
      error: 'error' in telegram ? telegram.error : null,
    },
  })
}

export const GET = withAccount(GET_handler)
