import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { telegramBreakerStatus } from '@/lib/telegram'
import { countRecords } from '@/lib/data-store'

export const runtime = 'nodejs'

/**
 * GET /api/dashboard/diagnostics/sync
 * Telegram sync health for the dashboard: flood-breaker state + local counts.
 * breaker.open=true means Telegram is being rested after repeated floods —
 * writes stay local (durable:false) until the breaker half-opens and a sync
 * succeeds. Cooldowns are 120s windows; any success closes the breaker.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  return ok({
    telegram: telegramBreakerStatus(),
    localRecords: countRecords(user.dbUserId),
  })
}
