import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/** POST /api/cache/increment — { name, key, by? } atomic cache counter (default +1; negative decrements). */
async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const name = String(body.name ?? '').trim()
  const key = String(body.key ?? body.ckey ?? '').trim()
  const by = Number(body.by ?? 1)
  if (!name || !key) return uerr('VALIDATION_ERROR', 'Fields `name` and `key` are required.', 400)
  if (!Number.isFinite(by) || by === 0) return uerr('VALIDATION_ERROR', 'Field `by` must be a non-zero number.', 400)
  const { getKey, setKey } = await import('@/lib/kv')
  const full = `cache:${name}:${key}`
  const cur = await getKey(cred.cred.user, full, 'default')
  const raw = typeof cur?.value === 'number' ? cur.value : 0
  if (cur && typeof cur.value !== 'number') return uerr('VALIDATION_ERROR', 'Cache entry holds a non-numeric value.', 400)
  const next = raw + by
  const r = await setKey(cred.cred.user, { key: full, collection: 'default', json: next, ttlMinutes: 3600 })
  return uok({ cache: name, key, previous: raw, value: next, by, expiresAt: r.expiresAt ?? null })
}

export const POST = withAccount(POST_handler)
