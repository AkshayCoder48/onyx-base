import { NextRequest } from 'next/server'
import { convergeAccountView } from '@/lib/kv'
import { authenticate, ok, fail } from '@/lib/auth'
import { v7Ok } from '@/lib/v7'
import { getStats } from '@/lib/data-store'

export const runtime = 'nodejs'

/**
 * GET /api/dashboard/stats — high-level numbers for the dashboard overview.
 */
export async function GET(req: NextRequest) {
  const user = await authenticate(req.headers.get('authorization'))
  if (!user) return fail('Unauthorized.', 401)

  // Read-your-writes: converge with the durable tip before answering.
  const forceFresh = req.nextUrl.searchParams.get('fresh') === '1'
  await convergeAccountView(user, { forceFresh })
  const stats = getStats(user.dbUserId)

  return v7Ok(stats, req.headers.get('if-none-match'))
}
