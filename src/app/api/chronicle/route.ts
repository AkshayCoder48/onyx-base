import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/chronicle — paginated database activity history (PRD Chronicle).
 *   ?limit=&offset=&action=&since=  — filters; ?stats=1 → per-action counts.
 * Per-key trail + restore live in the catch-all child ([...segments]).
 */

async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listLogs } = await import('@/lib/data-store')
  const p = req.nextUrl.searchParams
  const limit = Math.min(Math.max(Number(p.get('limit') ?? 100), 1), 1000)
  const offset = Math.max(Number(p.get('offset') ?? 0), 0)

  if (p.get('stats') === '1') {
    const items = listLogs(cred.cred.user.dbUserId, { limit: 10000 })
    const byAction = new Map<string, number>()
    for (const l of items) byAction.set(l.action, (byAction.get(l.action) ?? 0) + 1)
    return uok({
      total: items.length,
      byAction: Array.from(byAction.entries()).map(([action, count]) => ({ action, count })).sort((a, b) => b.count - a.count),
    })
  }

  const since = p.get('since')
  let items = listLogs(cred.cred.user.dbUserId, { limit: 10_000 })
  if (p.get('action')) items = items.filter((l) => l.action === p.get('action'))
  if (since) {
    const t = Date.parse(since)
    if (Number.isFinite(t)) items = items.filter((l) => Date.parse(l.createdAt) >= t)
  }
  const page = items.slice(offset, offset + limit)
  return uok({ events: page, count: items.length, limit, offset })
}

export const GET = withAccount(GET_handler)
