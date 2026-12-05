import { NextRequest } from 'next/server'
import { authenticate, ok, fail } from '@/lib/auth'
import { v7Ok } from '@/lib/v7'
import { listKeysWithRehydrate, setKey, deleteKey } from '@/lib/kv'

export const runtime = 'nodejs'

/**
 * GET /api/dashboard/records?collection=&q=&fresh=1
 * Returns all records for the authenticated developer, optionally filtered.
 * Uses the rehydrating list so a cold/sprayed instance still shows the
 * durable truth instead of its own empty memory. `fresh=1` (the client's
 * immediate post-mutation refetch) forces a real tip check — read-your-
 * writes across serverless instances.
 */
export async function GET(req: NextRequest) {
  const user = await authenticate(req.headers.get('authorization'))
  if (!user) return fail('Unauthorized.', 401)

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
  const user = await authenticate(req.headers.get('authorization'))
  if (!user) return fail('Unauthorized.', 401)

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
  return ok({ record })
}
