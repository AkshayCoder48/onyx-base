import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok } from '@/lib/auth'
import { sweepExpiredRecords } from '@/lib/db-features'

export const runtime = 'nodejs'
export const maxDuration = 120

/**
 * POST /api/v1/maintenance/sweep — bulk-expire: tombstone every live record
 * whose TTL is past. (Reads already treat expired keys as missing — this
 * reclaims storage + manifest bytes.)
 */
async function POST_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const r = await sweepExpiredRecords(user)
  return ok(r)
}

export const POST = withAccount(POST_handler)
