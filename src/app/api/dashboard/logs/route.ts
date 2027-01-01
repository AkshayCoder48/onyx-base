import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { convergeAccountView } from '@/lib/kv'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { v7Ok } from '@/lib/http-cache'
import { listLogs } from '@/lib/data-store'

export const runtime = 'nodejs'

/** GET /api/dashboard/logs?limit=100 — recent audit log entries. */
async function GET_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const limit = Math.min(Number(req.nextUrl.searchParams.get('limit')) || 100, 500)
  const action = req.nextUrl.searchParams.get('action') || undefined

  // Read-your-writes: converge with the durable tip before answering.
  const forceFresh = req.nextUrl.searchParams.get('fresh') === '1'
  await convergeAccountView(user, { forceFresh })
  const logs = listLogs(user.dbUserId, { limit, action })
  return v7Ok({
    logs: logs.map((l) => ({
      id: l.id,
      action: l.action,
      key: l.key,
      detail: l.detail,
      source: l.source,
      ip: l.ip,
      createdAt: l.createdAt,
    })),
  }, req.headers.get('if-none-match'))
}

export const GET = withAccount(GET_handler)
