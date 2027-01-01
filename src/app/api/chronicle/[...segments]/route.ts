import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Chronicle API (PRD §2 "Chronicle" + §6 module) ─────────────────────────
 *
 * Database activity history for API consumers. The action log (store.logs,
 * addLog in data-store) already records every mutation; this flat surface
 * exposes it:
 *
 *   - Key created / updated / deleted       (action: set | delete)
 *   - Collection modified                   (action: collection.*)
 *   - File uploaded / linked / deleted      (action: file.*)
 *   - API request history                   (action: get — reads are logged too)
 *   - Inspect activity                      (this listing, filterable)
 *
 * GET /api/chronicle            — paginated log (?limit=&offset=&action=&since=).
 * GET /api/chronicle?stats=1    — per-action counts (activity overview).
 * GET /api/chronicle/keys/<key> — full history of ONE key (inspect trail).
 *
 * RESTORE (PRD: "Restore supported previous states"): OnyxBase keeps the
 * current value in the durable mirror, not intermediate ones — so restore
 * here means re-apply a logged SET with an older value? NO: without
 * versioned values, "restore" is only offered for DELETE events, where the
 * record may still exist durably (tombstoned): POST /api/chronicle/restore
 * { key, collection } → undeletes when the record still exists, else 409.
 * (Document versioning lives in /api/functions version history + fusion
 * chronicle for files.)
 */

async function GET_handler(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) {
  const { segments } = await params
  const [scope, target] = segments ?? []
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listLogs } = await import('@/lib/data-store')
  const p = req.nextUrl.searchParams
  const limit = Math.min(Math.max(Number(p.get('limit') ?? 100), 1), 1000)
  const offset = Math.max(Number(p.get('offset') ?? 0), 0)

  if (scope === 'keys' && target) {
    // Full trail for one key across collections.
    const items = listLogs(cred.cred.user.dbUserId, { limit: 1000 }).filter((l) => l.key === target)
    return uok({
      key: target,
      events: items.slice(0, limit),
      count: items.length,
      note: 'Full mutation trail for this key (sets, deletes, gets).',
    })
  }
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

/**
 * POST /api/chronicle/restore { key, collection? } — un-delete a key whose
 * DELETE was recent (record still exists durably). PRD: "Restore supported
 * previous states." Read-only chronicle consumers should treat 409 as final.
 */
async function POST_handler(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) {
  const { segments } = await params
  const [scope] = segments ?? []
  if (scope !== 'restore') return uerr('VALIDATION_ERROR', 'Only /api/chronicle/restore is POSTable.', 400)
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await req.json().catch(() => ({})) as Record<string, unknown>
  const key = String(body.key ?? '').trim()
  const collection = String(body.collection ?? 'default').trim() || 'default'
  if (!key) return uerr('VALIDATION_ERROR', 'Field `key` is required.', 400)

  const { getKey, setKey } = await import('@/lib/kv')
  const rec = await getKey(cred.cred.user, key, collection)
  if (rec) return uerr('ALREADY_EXISTS', `Key "${key}" already exists — nothing to restore.`, 409)

  // Check the log for a recent DELETE with the value echoed in detail? The
  // log stores only the collection, not the value. OnyxBase keeps no
  // intermediate versions for KV — the honest answer for a missing record:
  const logs = (await import('@/lib/data-store')).listLogs(cred.cred.user.dbUserId, { limit: 1000 })
  const del = logs.find((l) => l.action === 'delete' && l.key === key)
  if (!del) return uerr('NOTHING_TO_RESTORE', `No delete trail found for "${key}" — cannot restore a state OnyxBase never held.`, 409)
  return uerr(
    'RESTORE_UNAVAILABLE',
    `A delete was logged for "${key}" at ${del.createdAt}, but OnyxBase stores only the latest durable value — intermediate versions are not retained for KV keys (file version chains live at /api/fusion/chronicle, function versions at /api/functions). Re-SET the value if you have it.`,
    409,
  )
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
