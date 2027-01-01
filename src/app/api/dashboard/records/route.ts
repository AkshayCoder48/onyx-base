import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { v7Ok } from '@/lib/http-cache'
import { lastThrottleInfo } from '@/lib/mtproto/files'
import { setKey, deleteKey } from '@/lib/kv'

export const runtime = 'nodejs'
// maxDuration 60: the durability gates (20-25s server-side caps over the
// Telegram sync) must be allowed to COMPLETE. With the platform default
// (10-15s) Vercel aborted mid-gate requests (500/FUNCTION_INVOCATION_TIMEOUT),
// the client re-POSTed, and a single SET amplified into a minute-plus of
// retries. 60s is the Hobby-plan ceiling; the gates themselves stay bounded
// at 20-25s so the function normally returns in 2-4s.
export const maxDuration = 60

/**
 * GET /api/dashboard/records?collection=&q=&limit=&offset=&fresh=1
 * Returns records for the authenticated developer, optionally filtered.
 * Uses the rehydrating list so a cold/sprayed instance still shows the
 * durable truth instead of its own empty memory. `fresh=1` (the client's
 * immediate post-mutation refetch) forces a real tip check — read-your-
 * writes across serverless instances.
 *
 * PERF (PRD §7/§8): server-side pagination by default (limit 100, max 500).
 * The old shape shipped EVERY record on every tab load — at 100k+ keys the
 * dashboard transferred megabytes, parsed them client-side, then rendered
 * one 50-row page. `?limit=0` opts out (legacy full fetch, e.g. export).
 */
async function GET_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const collection = req.nextUrl.searchParams.get('collection') || undefined
  const q = req.nextUrl.searchParams.get('q')?.toLowerCase() || ''
  const forceFresh = req.nextUrl.searchParams.get('fresh') === '1'
  const limitParam = Number(req.nextUrl.searchParams.get('limit') ?? 100)
  const limit = req.nextUrl.searchParams.has('limit') && limitParam === 0 ? 0 : Math.min(Math.max(limitParam, 1), 500)
  const offset = Math.max(Number(req.nextUrl.searchParams.get('offset') ?? 0), 0)

  // Raw values (strings) WITH the read-your-writes net: filter + paginate on
  // cheap fields, parse only the returned page (the old path JSON.parsed
  // every value in the collection on every tab load).
  const { listKeysRawWithRehydrate } = await import('@/lib/kv')
  let rows = await listKeysRawWithRehydrate(user, collection, { forceFresh })
  if (q) {
    rows = rows.filter((r) => r.key.toLowerCase().includes(q) || r.value.toLowerCase().includes(q))
  }
  const total = rows.length
  const page = limit === 0 ? rows : rows.slice(offset, offset + limit)
  const records = page.map((r) => {
    let parsed: unknown = r.value
    if (r.valueRef?.fileId) parsed = `[large value — ${r.valueRef.bytes} bytes, fetch via GET]`
    else {
      try {
        parsed = JSON.parse(r.value)
      } catch {
        /* keep raw */
      }
    }
    return {
      key: r.key,
      value: parsed,
      valueType: r.valueType,
      collection: r.collection,
      updatedAt: r.updatedAt,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt ?? null,
      tags: r.tags ?? null,
    }
  })
  return v7Ok({ records, count: total, ...(limit !== 0 ? { limit, offset, hasMore: offset + records.length < total } : {}) }, req.headers.get('if-none-match'))
}

/**
 * POST /api/dashboard/records
 * Body: { "key", "value", "collection"?, "type"? }
 * Upserts a record from the dashboard UI.
 */
async function POST_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const body = await req.json().catch(() => null)
  if (!body || typeof body.key !== 'string' || !body.key.trim()) {
    return fail('`key` is required.', 400)
  }
  if (body.value === undefined) return fail('`value` is required.', 400)

  const record = await setKey(user, {
    key: body.key,
    collection: body.collection || 'default',
    source: 'dashboard',
    json: body.value,
  })
  // Throttle hint on durable:false — lets the client's retry loop back off
  // precisely (see record-dialog.tsx) instead of fixed-sleeping into a live
  // Telegram window (each blind retry burned a full 25s gate cycle).
  const throttle = record.durable ? undefined : (lastThrottleInfo() ?? undefined)
  return ok({ record, ...(throttle ? { throttle } : {}) })
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
