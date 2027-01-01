import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, valueTooLarge, MAX_VALUE_BYTES } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/cache/{name}/{ckey} — cache read (miss/expired → 404 CACHE_MISS).
 * PUT /api/cache/{name}/{ckey} — cache set (body: { value, ttlSeconds? }).
 * DELETE /api/cache/{name}/{ckey} — evict.
 */
async function GET_handler(req: NextRequest, { params }: { params: Promise<{ name: string; ckey: string }> }) {
  const { name, ckey } = await params
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { getKey } = await import('@/lib/kv')
  const rec = await getKey(cred.cred.user, `cache:${name}:${ckey}`, 'default')
  if (!rec) return uerr('CACHE_MISS', `Cache miss: "${name}:${ckey}" (never set or expired).`, 404)
  return uok({ cache: name, key: ckey, value: rec.value, expiresAt: rec.expiresAt ?? null })
}

async function PUT_handler(req: NextRequest, { params }: { params: Promise<{ name: string; ckey: string }> }) {
  const { name, ckey } = await params
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await (req.json().catch(() => ({}))) as Record<string, unknown>
  if (body.value === undefined) return uerr('VALIDATION_ERROR', 'Field `value` is required.', 400)
  if (valueTooLarge(body.value)) return uerr('PAYLOAD_TOO_LARGE', `Value exceeds the ${MAX_VALUE_BYTES}-byte limit.`, 413)
  const { setKey } = await import('@/lib/kv')
  const ttlSeconds = body.ttlSeconds !== undefined && body.ttlSeconds !== null ? Number(body.ttlSeconds) : undefined
  const r = await setKey(cred.cred.user, { key: `cache:${name}:${ckey}`, collection: 'default', json: body.value, ttlMinutes: ttlSeconds && ttlSeconds > 0 ? ttlSeconds / 60 : 3600 })
  return uok({ set: true, cache: name, key: ckey, expiresAt: r.expiresAt ?? null, durable: r.durable }, 201)
}

async function DELETE_handler(req: NextRequest, { params }: { params: Promise<{ name: string; ckey: string }> }) {
  const { name, ckey } = await params
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const { deleteKey } = await import('@/lib/kv')
  const r = await deleteKey(cred.cred.user, `cache:${name}:${ckey}`, 'default', 'unified-cache')
  if (!r.removed) return uerr('CACHE_MISS', `Cache miss: "${name}:${ckey}".`, 404)
  return uok({ evicted: true, cache: name, key: ckey })
}

export const GET = withAccount(GET_handler)
export const PUT = withAccount(PUT_handler)
export const DELETE = withAccount(DELETE_handler)
