import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, fail, ok } from '@/lib/auth'
import { mgetKeys } from '@/lib/kv'
import { resolveRequestId } from '@/lib/request-id'
import { perfLatency, perfStart } from '@/lib/perf'

export const runtime = 'nodejs'

/**
 * POST /v1/mget — multi-key GET in ONE round trip (PRD Phase 3: MGET).
 *
 * Body: { "keys": ["key1", "key2", ...], "collection"?: "default" }
 *   - keys: 1–100 non-empty strings (order preserved in the response).
 *   - collection: default collection for every key.
 *
 * Response: { ok: true, results: [{ key, collection, found, value?, type?, updatedAt? }], missing: ["keyN", ...] }
 *   - Missing keys are reported PER-KEY (found:false + the `missing` array) —
 *     the whole batch NEVER 404s because one key is absent.
 *
 * Perf contract: one auth, one freshness check (at most one fresh rehydrate
 * for collectively-missing keys), N in-memory engine lookups. Replaces the
 * GET-a;GET-b;GET-c pattern that paid N × (HTTP + auth + freshness getChat).
 */
const MGET_MAX_KEYS = 100

async function POST_handler(req: NextRequest) {
  const start = Date.now()
  const requestId = resolveRequestId(req.headers)
  const p = perfStart()

  const done = (res: Response): Response => {
    const durationMs = Date.now() - start
    perfLatency('op:v1.mget', durationMs)
    try {
      res.headers.set('Server-Timing', p.serverTiming())
    } catch {
      /* immutable-header runtimes: skip the header, keep the log */
    }
    console.log(
      JSON.stringify({
        t: new Date().toISOString(),
        requestId,
        route: '/v1/mget',
        method: 'POST',
        status: res.status,
        durationMs,
        operation: 'v1.mget',
        perf: p.report(),
      }),
    )
    return res
  }

  p.span('auth')
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  p.end('auth')
  if ('errorResponse' in auth) return done(auth.errorResponse)
  const user = auth.user

  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    return done(fail('Request body must be valid JSON.', 400))
  }

  const collection = (body.collection as string) || 'default'
  const keys = body.keys
  if (!Array.isArray(keys) || keys.length === 0) {
    return done(fail('`keys` must be a non-empty array of strings.', 400))
  }
  if (keys.length > MGET_MAX_KEYS) {
    return done(fail(`Too many keys (max ${MGET_MAX_KEYS} per mget).`, 400))
  }
  for (const k of keys) {
    if (typeof k !== 'string' || !k.trim()) {
      return done(fail('Every entry in `keys` must be a non-empty string.', 400))
    }
  }

  const z = authorize(user, req, { scope: 'read', collection })
  if (!z.ok) return done(authorizeFailResponse(z))

  p.span('op')
  try {
    const results = await mgetKeys(user, keys, collection)
    p.end('op')
    const missing = results.filter((r) => !r.found).map((r) => r.key)
    return done(ok({ results, missing, count: results.length - missing.length }))
  } catch (err) {
    p.end('op')
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`[v1/mget] failure:`, err)
    return done(fail(`mget failed: ${msg}`, 500))
  }
}

/**
 * GET /v1/mget?keys=k1,k2,k3&collection=default — convenience variant for
 * simple clients (comma-separated keys). Same semantics as POST.
 */
async function GET_handler(req: NextRequest) {
  const start = Date.now()
  const requestId = resolveRequestId(req.headers)
  const p = perfStart()
  const done = (res: Response): Response => {
    perfLatency('op:v1.mget', Date.now() - start)
    try {
      res.headers.set('Server-Timing', p.serverTiming())
    } catch {
      /* skip */
    }
    console.log(
      JSON.stringify({
        t: new Date().toISOString(),
        requestId,
        route: '/v1/mget',
        method: 'GET',
        status: res.status,
        durationMs: Date.now() - start,
        operation: 'v1.mget',
      }),
    )
    return res
  }

  p.span('auth')
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  p.end('auth')
  if ('errorResponse' in auth) return done(auth.errorResponse)
  const user = auth.user

  const collection = req.nextUrl.searchParams.get('collection') || 'default'
  const rawKeys = (req.nextUrl.searchParams.get('keys') || '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)
  if (rawKeys.length === 0) {
    return done(fail('`keys` query parameter must be a comma-separated list of keys.', 400))
  }
  if (rawKeys.length > MGET_MAX_KEYS) {
    return done(fail(`Too many keys (max ${MGET_MAX_KEYS} per mget).`, 400))
  }

  const z = authorize(user, req, { scope: 'read', collection })
  if (!z.ok) return done(authorizeFailResponse(z))

  p.span('op')
  try {
    const results = await mgetKeys(user, rawKeys, collection)
    p.end('op')
    const missing = results.filter((r) => !r.found).map((r) => r.key)
    return done(ok({ results, missing, count: results.length - missing.length }))
  } catch (err) {
    p.end('op')
    const msg = err instanceof Error ? err.message : String(err)
    return done(fail(`mget failed: ${msg}`, 500))
  }
}

export const POST = withAccount(POST_handler)
export const GET = withAccount(GET_handler)
