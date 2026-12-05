import { NextRequest } from 'next/server'
import { convergeAccountView } from '@/lib/kv'
import { authenticate, ok, fail } from '@/lib/auth'
import { v7Ok } from '@/lib/v7'
import { getAnalytics } from '@/lib/data-store'

export const runtime = 'nodejs'

/**
 * GET /api/dashboard/analytics — usage analytics:
 *  - record count by collection
 *  - value-type distribution
 *  - top keys by recent activity
 *  - 14-day activity series
 */
export async function GET(req: NextRequest) {
  const user = await authenticate(req.headers.get('authorization'))
  if (!user) return fail('Unauthorized.', 401)

  // Read-your-writes: converge with the durable tip before answering.
  const forceFresh = req.nextUrl.searchParams.get('fresh') === '1'
  await convergeAccountView(user, { forceFresh })
  const analytics = getAnalytics(user.dbUserId)

  return v7Ok(analytics, req.headers.get('if-none-match'))
}
