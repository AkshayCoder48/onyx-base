import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Counters & analytics (PRD §5.7) ──────────────────────────────────────
 *
 * POST /api/counters — { name, event?, by?: 1 } — increment a named counter
 *   (`ctr:<name>`). `event` (e.g. 'signup', 'pageview') tracks per-name
 *   event counts inside the counter record: { total, events: {…} }.
 *   `by` may be negative (decrement). Creates from 0 if missing.
 * GET /api/counters — list all counters with totals + event breakdowns.
 * GET /api/counters/{name} — read one.
 */
const ctrKey = (name: string) => `ctr:${name}`

interface CounterDoc { total: number; events: Record<string, number>; updatedAt: string }

async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const name = String(body.name ?? '').trim()
  const event = body.event !== undefined ? String(body.event).trim() : ''
  const by = Number(body.by ?? 1)
  if (!name) return uerr('VALIDATION_ERROR', 'Field `name` is required.', 400)
  if (!Number.isFinite(by) || by === 0) return uerr('VALIDATION_ERROR', 'Field `by` must be a non-zero number.', 400)
  if (name.length > 128) return uerr('VALIDATION_ERROR', 'Counter name too long (max 128).', 400)
  const { getKey, setKey } = await import('@/lib/kv')
  const cur = await getKey(cred.cred.user, ctrKey(name), 'default')
  const doc: CounterDoc = (cur && typeof cur.value === 'object' && cur.value !== null && !Array.isArray(cur.value) && 'total' in (cur.value as Record<string, unknown>)
    ? { total: Number((cur.value as CounterDoc).total ?? 0), events: (cur.value as CounterDoc).events ?? {}, updatedAt: (cur.value as CounterDoc).updatedAt ?? '' }
    : { total: 0, events: {}, updatedAt: '' })
  doc.total += by
  if (event) doc.events[event] = (doc.events[event] ?? 0) + by
  const r = await setKey(cred.cred.user, { key: ctrKey(name), collection: 'default', json: { total: doc.total, events: doc.events, updatedAt: new Date().toISOString() } })
  return uok({ name, total: doc.total, events: doc.events, by, updatedAt: r.updatedAt }, 201)
}

async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listKeysRaw } = await import('@/lib/kv')
  // PERF: raw listing — only ctr:* rows are parsed (the old path parsed
  // every value in the collection to serve a few counters).
  const items = (await listKeysRaw(cred.cred.user, 'default')).filter((i) => i.key.startsWith('ctr:'))
  const counters = items.map((i) => {
    let v: unknown
    try { v = JSON.parse(i.value) } catch { v = i.value }
    return { name: i.key.slice(4), ...(typeof v === 'object' && v !== null ? (v as CounterDoc) : { total: v }) }
  })
  return uok({ counters, count: counters.length, grandTotal: counters.reduce((n, c) => n + Number(c.total ?? 0), 0) })
}

export const POST = withAccount(POST_handler)
export const GET = withAccount(GET_handler)
