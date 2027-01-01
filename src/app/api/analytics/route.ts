import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, resolveCredential } from '@/lib/unified-api'
import type { ApiErrorEntry } from '@/lib/error-log'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Usage Analytics API (PRD §3: "Usage Analytics — requests, storage,
 *    bandwidth and errors") ──────────────────────────────────────────────────
 *
 * GET /api/analytics            — the full usage picture over ?days= (default 7):
 *   - requests:   total API requests logged (reads/writes/other) + per-day chart data
 *   - storage:    records, collections, storageBytes + file bytes
 *   - bandwidth:  file download events (count) + delivered bytes (size × downloads)
 *   - errors:     recorded API errors (from the Error Explorer store) + rate
 *
 * GET /api/analytics?summary=1  — just the headline numbers (cheap dashboard tile).
 *
 * All from the account's own durable stores: the action log (per-day
 * activity from getStats), file records (downloads/bytes), and the
 * __errors__ collection (Error Explorer).
 */

interface DayBucket { day: string; requests: number; errors: number; downloads: number }

function dayKey(iso: string): string {
  return iso.slice(0, 10)
}

async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const p = req.nextUrl.searchParams
  const days = Math.min(Math.max(Number(p.get('days') ?? 7), 1), 30)
  const summaryOnly = p.get('summary') === '1'
  const sinceIso = new Date(Date.now() - days * 86400_000).toISOString()

  const { getStats, listLogs, listCollections, listFileRecords } = await import('@/lib/data-store')
  const { listKeys } = await import('@/lib/kv')
  const user = cred.cred.user

  const stats = getStats(user.dbUserId) as {
    records: number; collections: number; logs: number
    storageBytes: number; files: number; fileBytes: number
    activityByDay: Record<string, number>; activityByAction: Record<string, number>
  }
  const files = listFileRecords(user.dbUserId)
  const errors = (await listKeys(user, '__errors__').catch(() => []))
    .filter((i) => i.key.startsWith('err:'))
    .map((i) => ({ ...(i.value as object), at: (i.value as ApiErrorEntry).at ?? i.createdAt })) as unknown as ApiErrorEntry[]

  // ── Requests (per-day from the action log) ───────────────────────────────
  const logs = listLogs(user.dbUserId, { limit: 10_000 })
  const requestsTotal = logs.length
  const reads = logs.filter((l) => l.action === 'get' || l.action === 'mget').length
  const writes = logs.filter((l) => l.action === 'set' || l.action === 'import' || l.action === 'delete').length

  // ── Bandwidth: download events × file sizes ──────────────────────────────
  let downloadEvents = 0
  let deliveredBytes = 0
  for (const f of files) {
    downloadEvents += f.downloads
    deliveredBytes += f.downloads * f.size
  }

  // ── Errors: recent (in window) + all-time ────────────────────────────────
  const errorsInWindow = errors.filter((e) => e.at >= sinceIso)
  const errorRate = requestsTotal + errorsInWindow.length > 0
    ? errorsInWindow.length / (requestsTotal + errorsInWindow.length)
    : 0

  if (summaryOnly) {
    return uok({
      window: `${days}d`,
      requests: requestsTotal,
      storageBytes: stats.storageBytes,
      fileBytes: stats.fileBytes,
      files: stats.files,
      downloadEvents,
      deliveredBytes,
      errors: errorsInWindow.length,
      errorRate: Number(errorRate.toFixed(4)),
    })
  }

  // ── Per-day buckets (requests, errors, downloads) ────────────────────────
  const byDay = new Map<string, DayBucket>()
  const today = dayKey(new Date().toISOString())
  for (let d = days - 1; d >= 0; d--) {
    const k = dayKey(new Date(Date.now() - d * 86400_000).toISOString())
    byDay.set(k, { day: k, requests: 0, errors: 0, downloads: 0 })
  }
  for (const l of logs) {
    const k = dayKey(l.createdAt)
    const b = byDay.get(k)
    if (b) b.requests++
  }
  for (const e of errors) {
    const k = dayKey(e.at)
    const b = byDay.get(k)
    if (b) b.errors++
  }
  // Downloads are cumulative counters (no timestamps) — they roll up into
  // today's bucket; the note explains the grain.
  byDay.get(today)!.downloads = downloadEvents

  const topErrors = new Map<string, number>()
  for (const e of errorsInWindow) topErrors.set(e.code, (topErrors.get(e.code) ?? 0) + 1)

  return uok({
    window: `${days}d`,
    requests: {
      total: requestsTotal,
      reads,
      writes,
      other: requestsTotal - reads - writes,
      perDay: Array.from(byDay.values()),
    },
    storage: {
      records: stats.records,
      collections: stats.collections,
      storageBytes: stats.storageBytes,
      files: stats.files,
      fileBytes: stats.fileBytes,
    },
    bandwidth: {
      downloadEvents,
      deliveredBytes,
      note: 'Delivered bytes = file size × download counter. Per-day breakdown tracks file events, cumulative download counts roll into today.',
    },
    errors: {
      total: errorsInWindow.length,
      allTime: errors.length,
      errorRate: Number(errorRate.toFixed(4)),
      byCode: Array.from(topErrors.entries()).map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count),
      recent: errorsInWindow.slice(0, 10).map((e) => ({ requestId: e.requestId, code: e.code, status: e.status, at: e.at, path: e.path ?? null })),
    },
  })
}

export const GET = withAccount(GET_handler)
