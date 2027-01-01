import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, resolveCredential } from '@/lib/unified-api'
import type { ApiErrorEntry } from '@/lib/error-log'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/errors/{requestId} — the full recorded error trail for ONE
 * request ID (Error Explorer detail view). The flat list/stats/clear live
 * at /api/errors (route.ts in this directory).
 */

async function GET_handler(req: NextRequest, { params }: { params: Promise<{ requestId: string }> }) {
  const { requestId } = await params
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listKeys } = await import('@/lib/kv')
  const items = (await listKeys(cred.cred.user, '__errors__').catch(() => []))
    .filter((i) => i.key.startsWith('err:'))
    .map((i) => ({ ...(i.value as object), at: (i.value as ApiErrorEntry).at ?? i.createdAt }))
    .sort((a, b) => ((a as ApiErrorEntry).at < (b as ApiErrorEntry).at ? 1 : -1)) as unknown as ApiErrorEntry[]
  const trail = items.filter((e) => e.requestId === requestId)
  return uok({ requestId, errors: trail, count: trail.length, note: 'Every recorded error carrying this request ID.' })
}

export const GET = withAccount(GET_handler)
