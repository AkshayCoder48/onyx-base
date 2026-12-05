import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { v7Ok } from '@/lib/v7'
import { lastThrottleInfo } from '@/lib/telegram'
import { listKeysWithRehydrate, setKey, deleteKey } from '@/lib/kv'

export const runtime = 'nodejs'
// maxDuration 60: the durability gates (20-25s server-side caps over the
// Telegram sync) must be allowed to COMPLETE. With the platform default
// (10-15s) Vercel aborted mid-gate requests (500/FUNCTION_INVOCATION_TIMEOUT),
// the client re-POSTed, and a single SET amplified into a minute-plus of
// retries. 60s is the Hobby-plan ceiling; the gates themselves stay bounded
// at 20-25s so the function normally returns in 2-4s.
export const maxDuration = 60

/**
 * GET /api/dashboard/records?collection=&q=&fresh=1
 * Returns all records for the authenticated developer, optionally filtered.
 * Uses the rehydrating list so a cold/sprayed instance still shows the
 * durable truth instead of its own empty memory. `fresh=1` (the client's
 * immediate post-mutation refetch) forces a real tip check — read-your-
 * writes across serverless instances.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const collection = req.nextUrl.searchParams.get('collection') || undefined
  const q = req.nextUrl.searchParams.get('q')?.toLowerCase() || ''
  const forceFresh = req.nextUrl.searchParams.get('fresh') === '1'
  let records = await listKeysWithRehydrate(user, collection, { forceFresh })
  if (q) {
    records = records.filter((r) => r.key.toLowerCase().includes(q) || JSON.stringify(r.value).toLowerCase().includes(q))
  }
  return v7Ok({ records, count: records.length }, req.headers.get('if-none-match'))
}

/**
 * POST /api/dashboard/records
 * Body: { "key", "value", "collection"?, "type"? }
 * Upserts a record from the dashboard UI.
 */
export async function POST(req: NextRequest) {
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
