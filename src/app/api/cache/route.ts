import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody, valueTooLarge, MAX_VALUE_BYTES } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Cache API (PRD §5.6) ─────────────────────────────────────────────────
 *
 * A namespaced KV cache on the same engine: `cache:<name>:<ckey>` keys in
 * the user's own `default` collection — invisible to normal key listings
 * (prefixed keys are filtered out of /api/keys output via `prefix=` opt-in).
 *
 * GET /api/cache/{name}/{ckey} — read (404 on miss/expired).
 * PUT /api/cache/{name}/{ckey} — set { value, ttlSeconds? }.
 * DELETE /api/cache/{name}/{ckey} — evict.
 * GET /api/cache — list namespaces + entry counts.
 *
 * POST /api/cache/increment — { name, key, by? } atomic ±.
 */
const cacheKey = (name: string, ckey: string) => `cache:${name}:${ckey}`

async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listKeysRaw } = await import('@/lib/kv')
  // PERF: raw listing — zero JSON parsing (only key shapes are inspected).
  const items = await listKeysRaw(cred.cred.user, 'default')
  const caches = new Map<string, number>()
  for (const i of items) {
    if (!i.key.startsWith('cache:')) continue
    const name = i.key.split(':')[1] ?? ''
    caches.set(name, (caches.get(name) ?? 0) + 1)
  }
  return uok({ caches: Array.from(caches.entries()).map(([name, entries]) => ({ name, entries })), total: Array.from(caches.values()).reduce((a, b) => a + b, 0) })
}

async function PUT_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const name = String(body.name ?? '').trim()
  const key = String(body.key ?? body.ckey ?? '').trim()
  if (!name || !key) return uerr('VALIDATION_ERROR', 'Fields `name` and `key` are required.', 400)
  if (body.value === undefined) return uerr('VALIDATION_ERROR', 'Field `value` is required.', 400)
  if (valueTooLarge(body.value)) return uerr('PAYLOAD_TOO_LARGE', `Value exceeds the ${MAX_VALUE_BYTES}-byte limit.`, 413)
  const { setKey } = await import('@/lib/kv')
  const ttlSeconds = body.ttlSeconds !== undefined && body.ttlSeconds !== null ? Number(body.ttlSeconds) : undefined
  const r = await setKey(cred.cred.user, {
    key: cacheKey(name, key),
    collection: 'default',
    json: body.value,
    ttlMinutes: ttlSeconds && ttlSeconds > 0 ? ttlSeconds / 60 : 3600, // default 1h cache TTL
  })
  return uok({ set: true, cache: name, key, expiresAt: r.expiresAt ?? null, durable: r.durable }, 201)
}

async function DELETE_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const p = req.nextUrl.searchParams
  const name = p.get('name') ?? ''
  const key = p.get('key') ?? p.get('ckey') ?? ''
  if (!name || !key) return uerr('VALIDATION_ERROR', 'Query parameters `name` and `key` are required.', 400)
  const { deleteKey } = await import('@/lib/kv')
  const r = await deleteKey(cred.cred.user, cacheKey(name, key), 'default', 'unified-cache')
  if (!r.removed) return uerr('CACHE_MISS', `Cache entry "${name}:${key}" not found (or expired).`, 404)
  return uok({ evicted: true, cache: name, key })
}

export const GET = withAccount(GET_handler)
export const PUT = withAccount(PUT_handler)
export const DELETE = withAccount(DELETE_handler)
