import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, ok, fail } from '@/lib/auth'
import { listCollections } from '@/lib/data-store'
import { getKey, setKey, deleteKey } from '@/lib/kv'
import { recordToRow, type TableRow } from '@/lib/tables'

export const runtime = 'nodejs'
export const maxDuration = 60

type RouteContext = { params: Promise<{ name: string; id: string }> }

/**
 * GET /api/v1/tables/:name/rows/:id — one row (auto-generated).
 */
async function GET_handler(req: NextRequest, ctx: RouteContext) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { name, id } = await ctx.params

  const z = authorize(user, req, { scope: 'read', table: name })
  if (!z.ok) return authorizeFailResponse(z)

  const cols = listCollections(user.dbUserId)
  if (!cols.some((c) => c.name === name)) return fail(`Table "${name}" does not exist.`, 404)

  const rec = await getKey(user, id, name)
  if (!rec) return fail(`Row "${id}" does not exist in table "${name}".`, 404)
  const row: TableRow = recordToRow(rec)
  return ok({ row })
}

/**
 * PUT /api/v1/tables/:name/rows/:id — full-row upsert (create or replace).
 * Body: the row's fields (id in the body must match the URL id or be absent).
 */
async function PUT_handler(req: NextRequest, ctx: RouteContext) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { name, id } = await ctx.params

  const z = authorize(user, req, { scope: 'write', table: name })
  if (!z.ok) return authorizeFailResponse(z)

  let body: Record<string, unknown>
  try {
    body = (await req.json()) as Record<string, unknown>
  } catch {
    return fail('Expected a JSON row body.', 400)
  }
  if (body.id !== undefined && String(body.id) !== id) {
    return fail(`Body id "${String(body.id)}" does not match the URL id "${id}".`, 400)
  }
  const fields = { ...body }
  delete fields.id
  const res = await setKey(user, { collection: name, key: id, json: fields, source: 'api' })
  return ok({ row: { id, ...fields }, durable: res.durable, updatedAt: res.updatedAt })
}

/**
 * PATCH /api/v1/tables/:name/rows/:id — partial update (fields merged).
 */
async function PATCH_handler(req: NextRequest, ctx: RouteContext) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { name, id } = await ctx.params

  const z = authorize(user, req, { scope: 'write', table: name })
  if (!z.ok) return authorizeFailResponse(z)

  let patch: Record<string, unknown>
  try {
    patch = (await req.json()) as Record<string, unknown>
  } catch {
    return fail('Expected a JSON patch body.', 400)
  }
  if ('id' in patch) delete patch.id

  const current = await getKey(user, id, name)
  if (!current) return fail(`Row "${id}" does not exist in table "${name}".`, 404)
  const currentFields = (typeof current.value === 'object' && current.value !== null && !Array.isArray(current.value)
    ? current.value
    : { value: current.value }) as Record<string, unknown>
  const merged = { ...currentFields, ...patch }
  const res = await setKey(user, { collection: name, key: id, json: merged, source: 'api' })
  return ok({ row: { id, ...merged }, durable: res.durable, updatedAt: res.updatedAt })
}

/**
 * DELETE /api/v1/tables/:name/rows/:id — delete one row.
 */
async function DELETE_handler(req: NextRequest, ctx: RouteContext) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { name, id } = await ctx.params

  const z = authorize(user, req, { scope: 'delete', table: name })
  if (!z.ok) return authorizeFailResponse(z)

  const res = await deleteKey(user, id, name, 'api')
  if (!res.removed) return fail(`Row "${id}" does not exist in table "${name}".`, 404)
  return ok({ deleted: true, id, durable: res.durable })
}

export const GET = withAccount(GET_handler)
export const PUT = withAccount(PUT_handler)
export const PATCH = withAccount(PATCH_handler)
export const DELETE = withAccount(DELETE_handler)
