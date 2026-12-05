import { NextRequest } from 'next/server'
import { convergeAccountView } from '@/lib/kv'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { v7Ok } from '@/lib/v7'
import { getStats } from '@/lib/data-store'

export const runtime = 'nodejs'

/**
 * GET /api/dashboard/stats — high-level numbers for the dashboard overview.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  // Read-your-writes: converge with the durable tip before answering.
  const forceFresh = req.nextUrl.searchParams.get('fresh') === '1'
  await convergeAccountView(user, { forceFresh })
  const stats = getStats(user.dbUserId)

  return v7Ok(stats, req.headers.get('if-none-match'))
}
