import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, ok, fail } from '@/lib/auth'
import { bulkOps, type BulkOp } from '@/lib/db-features'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/v1/bulk — batched set/delete ops with ONE durability gate.
 *
 * Body: { "ops": [
 *   { "op": "set", "collection": "default", "key": "a", "value": 1,
 *     "ttlMinutes": 60, "tags": ["prod"] },
 *   { "op": "del", "collection": "default", "key": "b" }
 * ] }
 *
 * Caps at 1000 ops; per-op errors reported without failing the batch.
 */
async function POST_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const body = await req.json().catch(() => ({}))
  if (!Array.isArray(body.ops) || body.ops.length === 0) {
    return fail('`ops` must be a non-empty array of {op:"set"|"del", key, ...}.', 400)
  }
  if (body.ops.length > 1000) {
    return fail('Bulk is capped at 1000 ops per call.', 400)
  }

  let bytesWritten = 0
  try {
    for (const o of body.ops) {
      if (o && typeof o === 'object' && o.op === 'set' && o.value !== undefined) {
        bytesWritten += Buffer.byteLength(JSON.stringify(o.value))
      }
    }
  } catch {
    /* counting best-effort */
  }
  const z = authorize(user, req, { scope: 'write', collection: 'default', bytesWritten })
  if (!z.ok) return authorizeFailResponse(z)

  const ops = body.ops as BulkOp[]
  const result = await bulkOps(user, ops, 'api')
  return ok({
    applied: result.applied,
    errors: result.errors,
    durable: result.durable,
  })
}

export const POST = withAccount(POST_handler)
