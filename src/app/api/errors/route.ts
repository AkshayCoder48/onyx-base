import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, resolveCredential } from '@/lib/unified-api'
import type { ApiErrorEntry } from '@/lib/error-log'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Error Explorer API (PRD §3: "Error Explorer — detailed API error logs") ──
 *
 * GET    /api/errors          — newest-first (?limit=&offset=&code=&status=&since=&path=).
 * GET    /api/errors?stats=1  — counts by code / status / path.
 * DELETE /api/errors          — clear all (?before=<ISO> keeps newer).
 *
 * Per-request-ID trails: GET /api/errors/{requestId}.
 * Recording: lib/error-log.ts recordError() — called from the error paths
 * of the flat API surface (best-effort, never blocks the response).
 */

async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listKeys } = await import('@/lib/kv')
  const p = req.nextUrl.searchParams

  const items = (await listKeys(cred.cred.user, '__errors__').catch(() => []))
    .filter((i) => i.key.startsWith('err:'))
    .map((i) => ({ ...(i.value as object), at: (i.value as ApiErrorEntry).at ?? i.createdAt }))
    .sort((a, b) => ((a as ApiErrorEntry).at < (b as ApiErrorEntry).at ? 1 : -1)) as unknown as ApiErrorEntry[]

  if (p.get('stats') === '1') {
    const byCode = new Map<string, number>()
    const byStatus = new Map<string, number>()
    const byPath = new Map<string, number>()
    for (const e of items) {
      byCode.set(e.code, (byCode.get(e.code) ?? 0) + 1)
      byStatus.set(String(e.status), (byStatus.get(String(e.status)) ?? 0) + 1)
      byPath.set(e.path ?? '(unknown)', (byPath.get(e.path ?? '(unknown)') ?? 0) + 1)
    }
    const top = (m: Map<string, number>) => Array.from(m.entries()).map(([k, count]) => ({ name: k, count })).sort((a, b) => b.count - a.count).slice(0, 20)
    return uok({ total: items.length, byCode: top(byCode), byStatus: top(byStatus), byPath: top(byPath) })
  }

  const code = p.get('code')
  const status = p.get('status')
  const path = p.get('path')
  const since = p.get('since')
  let filtered = items
  if (code) filtered = filtered.filter((e) => e.code === code)
  if (status) filtered = filtered.filter((e) => String(e.status) === status)
  if (path) filtered = filtered.filter((e) => (e.path ?? '').includes(path))
  if (since) {
    const t = Date.parse(since)
    if (Number.isFinite(t)) filtered = filtered.filter((e) => Date.parse(e.at) >= t)
  }
  const limit = Math.min(Math.max(Number(p.get('limit') ?? 100), 1), 1000)
  const offset = Math.max(Number(p.get('offset') ?? 0), 0)
  return uok({ errors: filtered.slice(offset, offset + limit), count: filtered.length, limit, offset })
}

async function DELETE_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const { listKeys, deleteKey } = await import('@/lib/kv')
  const before = req.nextUrl.searchParams.get('before')
  const items = await listKeys(cred.cred.user, '__errors__').catch(() => [])
  let removed = 0
  for (const i of items) {
    if (!i.key.startsWith('err:')) continue
    if (before) {
      const at = (i.value as ApiErrorEntry).at ?? i.createdAt
      const t = Date.parse(before)
      if (Number.isFinite(t) && Date.parse(at) >= t) continue // keep newer
    }
    await deleteKey(cred.cred.user, i.key, '__errors__').catch(() => {})
    removed++
  }
  return uok({ cleared: true, removed, scope: before ? `errors before ${before}` : 'all' })
}

export const GET = withAccount(GET_handler)
export const DELETE = withAccount(DELETE_handler)
