import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/** GET /api/counters/{name} — one counter's total + event breakdown (0 when unset). */
async function GET_handler(req: NextRequest, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { getKey } = await import('@/lib/kv')
  const rec = await getKey(cred.cred.user, `ctr:${name}`, 'default')
  if (!rec) return uok({ name, total: 0, events: {}, exists: false })
  const v = (typeof rec.value === 'object' && rec.value !== null ? rec.value : { total: rec.value }) as { total?: number; events?: Record<string, number>; updatedAt?: string }
  return uok({ name, total: Number(v.total ?? 0), events: v.events ?? {}, updatedAt: v.updatedAt ?? rec.updatedAt, exists: true })
}

/** DELETE /api/counters/{name} — reset a counter to zero (removes it). */
async function DELETE_handler(req: NextRequest, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const { deleteKey } = await import('@/lib/kv')
  const r = await deleteKey(cred.cred.user, `ctr:${name}`, 'default', 'unified-counters')
  return uok({ reset: true, name, existed: r.removed })
}

export const GET = withAccount(GET_handler)
export const DELETE = withAccount(DELETE_handler)
