import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { convergeAccountView } from '@/lib/kv'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { v7Ok } from '@/lib/http-cache'
import { getAnalytics } from '@/lib/data-store'

export const runtime = 'nodejs'

/**
 * GET /api/dashboard/analytics — usage analytics:
 *  - record count by collection
 *  - value-type distribution
 *  - top keys by recent activity
 *  - 14-day activity series
 */
async function GET_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  // Read-your-writes: converge with the durable tip before answering.
  const forceFresh = req.nextUrl.searchParams.get('fresh') === '1'
  await convergeAccountView(user, { forceFresh })
  const analytics = getAnalytics(user.dbUserId)

  return v7Ok(analytics, req.headers.get('if-none-match'))
}

export const GET = withAccount(GET_handler)
