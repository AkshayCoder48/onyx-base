import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, coerceValue, fail, ok } from '@/lib/auth'
import { setKeysBulk, type BulkSetEntry } from '@/lib/kv'
import { lastThrottleInfo } from '@/lib/mtproto/files'
import { resolveRequestId } from '@/lib/request-id'
import { perfLatency, perfStart } from '@/lib/perf'

export const runtime = 'nodejs'
// maxDuration 60: the durability gates (20-25s server-side caps over the
// Telegram sync) must be allowed to COMPLETE. With the platform default
// (10-15s) Vercel aborted mid-gate requests (500/FUNCTION_INVOCATION_TIMEOUT),
// the client re-POSTed, and a single SET amplified into a minute-plus of
// retries. 60s is the Hobby-plan ceiling; the gates themselves stay bounded
// at 20-25s so the function normally returns in 2-4s.
export const maxDuration = 60

/**
 * POST /v1/mset — multi-key SET with ONE merged durability sync (PRD Phase 4:
 * MSET). N sequential /v1/set calls each run their own multi-RTT Telegram
 * sync and contend on the index pin; mset upserts all N keys in memory and
 * pays ONE sync (one doc upload + one pin + one verify) for the whole batch.
 *
 * Body: { "entries": [{ "key": "k1", "value": 1, "collection"?: "default" }, ...] }
 *   - entries: 1–100 items. `value` uses the same coercion as /v1/set
 *     (string values are coerced: numbers / booleans / JSON).
 *   - A top-level `collection` is the default when an entry omits its own.
 *
 * Response: { ok: true, results: [{ key, collection, ok, record?, error? }], durable, imported }
 *   - `durable` is shared by the batch: true when the ONE merged sync pinned.
 *   - Per-entry failures (bad key shape) never abort the batch.
 *
 * Idempotent (upsert per collection+key) — a client that receives
 * durable:false retries the WHOLE batch safely. Optional Idempotency-Key
 * semantics are unnecessary for correctness (unlike /v1/set's response
 * replay) because re-execution converges; clients may still send the header
 * for tracing.
 */
const MSET_MAX_ENTRIES = 100

async function POST_handler(req: NextRequest) {
  const start = Date.now()
  const requestId = resolveRequestId(req.headers)
  const p = perfStart()

  const done = (res: Response): Response => {
    const durationMs = Date.now() - start
    perfLatency('op:v1.mset', durationMs)
    try {
      res.headers.set('Server-Timing', p.serverTiming())
    } catch {
      /* immutable-header runtimes: skip the header, keep the log */
    }
    console.log(
      JSON.stringify({
        t: new Date().toISOString(),
        requestId,
        route: '/v1/mset',
        method: 'POST',
        status: res.status,
        durationMs,
        operation: 'v1.mset',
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

  const entries = body.entries
  if (!Array.isArray(entries) || entries.length === 0) {
    return done(fail('`entries` must be a non-empty array of { key, value, collection? } objects.', 400))
  }
  if (entries.length > MSET_MAX_ENTRIES) {
    return done(fail(`Too many entries (max ${MSET_MAX_ENTRIES} per mset).`, 400))
  }
  const defaultCollection = (body.collection as string) || 'default'

  const parsed: BulkSetEntry[] = []
  let totalBytes = 0
  for (const e of entries) {
    if (!e || typeof e !== 'object') {
      return done(fail('Every entry must be an object with `key` and `value`.', 400))
    }
    const eo = e as Record<string, unknown>
    const key = eo.key
    if (typeof key !== 'string' || !key.trim()) {
      return done(fail('Every entry needs a non-empty string `key`.', 400))
    }
    if (eo.value === undefined) {
      return done(fail(`Entry "${key.slice(0, 80)}" is missing \`value\`.`, 400))
    }
    const collection = (eo.collection as string) || defaultCollection
    // Per-collection write authorization (mirrors /v1/set).
    const z = authorize(user, req, {
      scope: 'write',
      collection,
      bytesWritten: 0, // byte quota is enforced on the TOTAL below
    })
    if (!z.ok) return done(authorizeFailResponse(z))
    // Same value coercion as /v1/set: string → coerce, anything else typed.
    const isRawString = typeof eo.value === 'string'
    const value = isRawString ? coerceValue(eo.value as string).value : eo.value
    totalBytes += Buffer.byteLength(JSON.stringify(value ?? null))
    parsed.push({ key, value, collection })
  }

  // Daily write quota on the batch total (per-minute counters already counted
  // the request itself via authorize above).
  const zq = authorize(user, req, { scope: 'write', collection: defaultCollection, bytesWritten: totalBytes })
  if (!zq.ok) return done(authorizeFailResponse(zq))

  p.span('op')
  try {
    const { results, durable } = await setKeysBulk(user, parsed, 'api')
    p.end('op')
    const imported = results.filter((r) => r.ok).length
    const throttle = durable ? undefined : (lastThrottleInfo() ?? undefined)
    return done(
      ok({
        results,
        durable,
        imported,
        ...(throttle ? { throttle } : {}),
      }),
    )
  } catch (err) {
    p.end('op')
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`[v1/mset] failure:`, err)
    return done(fail(`mset failed: ${msg}`, 500))
  }
}

export const POST = withAccount(POST_handler)
