import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, ok, fail, type AuthenticatedUser } from '@/lib/auth'
import {
  listCollections,
  upsertRecordsBulk,
  deleteRecord,
  flushAccountSync,
  resolveChatId,
  resolveBotToken,
} from '@/lib/data-store'
import { listKeysWithRehydrate, setKey, logAction, getKey } from '@/lib/kv'
import {
  SYSTEM_TABLES_COLLECTION,
  applyColumnDefaults,
  applyFilters,
  parseFilters,
  parseSort,
  projectRows,
  recordToRow,
  sortRows,
  validateRowAgainstSchema,
  type TableRow,
  parseSchemaFromRecordValue,
} from '@/lib/tables'

export const runtime = 'nodejs'
export const maxDuration = 60

type RouteContext = { params: Promise<{ name: string }> }

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 1000

/** Rows of a table (converged read). */
async function tableRows(user: AuthenticatedUser, table: string, forceFresh: boolean): Promise<TableRow[]> {
  const records = await listKeysWithRehydrate(user, table, { forceFresh })
  return records.map(recordToRow)
}

async function loadSchema(user: AuthenticatedUser, table: string) {
  const rec = await getKey(user, table, SYSTEM_TABLES_COLLECTION)
  return rec ? parseSchemaFromRecordValue(rec.value) : null
}

function parseLimitOffset(searchParams: URLSearchParams): { limit: number; offset: number } {
  const limit = Math.max(1, Math.min(MAX_LIMIT, Number(searchParams.get('limit') ?? DEFAULT_LIMIT) || DEFAULT_LIMIT))
  const offset = Math.max(0, Number(searchParams.get('offset') ?? 0) || 0)
  return { limit, offset }
}

function selectFields(searchParams: URLSearchParams): string[] {
  const sel = searchParams.get('select')
  if (!sel) return []
  return sel.split(',').map((s) => s.trim()).filter((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s))
}

/**
 * GET /api/v1/tables/:name/rows — the auto-generated REST read.
 *
 * Query params:
 *   filter=field:op:value  (repeatable; comma-AND within one value; ops:
 *                          eq, neq, gt, gte, lt, lte, like, in (|-or), exists)
 *   sort=field:asc|desc
 *   limit=N (default 50, max 1000) & offset=N
 *   select=field1,field2   (column projection; `id` always included)
 *
 * RLS: rows are read from the authenticated account's engine only — the
 * engine scopes by user (storage-level USING (auth.uid() = user_id)).
 */
async function GET_handler(req: NextRequest, ctx: RouteContext) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { name } = await ctx.params

  const z = authorize(user, req, { scope: 'read', table: name })
  if (!z.ok) return authorizeFailResponse(z)

  const cols = listCollections(user.dbUserId)
  if (!cols.some((c) => c.name === name)) return fail(`Table "${name}" does not exist.`, 404)

  const filterCheck = parseFilters(req.nextUrl.searchParams)
  if (!filterCheck.ok) return fail(filterCheck.error, 400)

  const forceFresh = req.nextUrl.searchParams.get('fresh') === '1'
  let rows = await tableRows(user, name, forceFresh)
  const totalMatching = rows.length
  rows = applyFilters(rows, filterCheck.filters)
  const filtered = rows.length
  rows = sortRows(rows, parseSort(req.nextUrl.searchParams))
  const { limit, offset } = parseLimitOffset(req.nextUrl.searchParams)
  const page = rows.slice(offset, offset + limit)
  const projected = projectRows(page, selectFields(req.nextUrl.searchParams))

  return ok({
    rows: projected,
    total: totalMatching,
    matching: filtered,
    limit,
    offset,
    hasMore: offset + page.length < filtered,
  })
}

/**
 * POST /api/v1/tables/:name/rows — insert row(s).
 * Body: a single row object, or { "rows": [ {...}, ... ] } for a bulk insert.
 * Row `id` (optional) becomes the engine key; auto-generated when omitted.
 * Schema validation runs when the table declares one.
 */
async function POST_handler(req: NextRequest, ctx: RouteContext) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { name } = await ctx.params

  const z = authorize(user, req, { scope: 'write', table: name })
  if (!z.ok) return authorizeFailResponse(z)

  let body: Record<string, unknown>
  try {
    body = (await req.json()) as Record<string, unknown>
  } catch {
    return fail('Expected a JSON row (or { rows: [...] }).', 400)
  }

  const rowsIn: Array<Record<string, unknown>> = Array.isArray(body.rows)
    ? (body.rows as Array<Record<string, unknown>>)
    : [body]

  const schema = await loadSchema(user, name)
  const existing = schema ? await tableRows(user, name, false) : []

  const items: Array<{ collection: string; key: string; value: string; valueType: string }> = []
  const seenIds = new Set<string>()

  for (const rowIn of rowsIn) {
    if (typeof rowIn !== 'object' || rowIn === null || Array.isArray(rowIn)) {
      return fail('Each row must be a JSON object.', 400)
    }
    const { id, ...fields } = rowIn as { id?: unknown } & Record<string, unknown>
    if (id !== undefined && typeof id !== 'string' && typeof id !== 'number') {
      return fail('Row id must be a string or number.', 400)
    }
    const rowId = id !== undefined ? String(id) : `row_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    if (seenIds.has(rowId)) return fail(`Duplicate row id "${rowId}" in the insert batch.`, 400)
    seenIds.add(rowId)

    applyColumnDefaults(schema, fields)

    const validationErrors = validateRowAgainstSchema(schema, { id: rowId, ...fields }, existing, false)
    if (validationErrors.length > 0) {
      return fail(`Row validation failed: ${validationErrors.join(' ')}`, 400, { code: 'schema_validation' })
    }
    items.push({ collection: name, key: rowId, value: JSON.stringify(fields), valueType: 'json' })
  }

  // Single row → the kv durability path (gate + offload + realtime notify).
  if (items.length === 1) {
    const res = await setKey(user, { collection: name, key: items[0].key, json: JSON.parse(items[0].value), source: 'api' })
    return ok({ inserted: 1, rows: [{ id: items[0].key }], durable: res.durable }, { status: 201 })
  }

  // Bulk → engine bulk upsert + one durability gate.
  const count = upsertRecordsBulk(user.dbUserId, user.userId, items)
  const durable = await flushAccountSync(user.userId).catch(() => false)
  await logAction(user, 'set', undefined, `table=${name} rows=${count} (bulk insert)`, 'api')
  return ok({ inserted: count, rows: items.map((i) => ({ id: i.key })), durable }, { status: 201 })
}

/**
 * DELETE /api/v1/tables/:name/rows — bulk delete by filter.
 * Requires either `?filter=…` or explicit `?all=1` (guards against wiping a
 * table by accident). Returns the ids removed.
 */
async function DELETE_handler(req: NextRequest, ctx: RouteContext) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { name } = await ctx.params

  const z = authorize(user, req, { scope: 'delete', table: name })
  if (!z.ok) return authorizeFailResponse(z)

  const filterCheck = parseFilters(req.nextUrl.searchParams)
  if (!filterCheck.ok) return fail(filterCheck.error, 400)
  const all = req.nextUrl.searchParams.get('all') === '1'
  if (filterCheck.filters.length === 0 && !all) {
    return fail('Bulk delete needs a filter=… (or the explicit ?all=1 confirm).', 400)
  }

  let rows = await tableRows(user, name, false)
  if (!all) rows = applyFilters(rows, filterCheck.filters)
  if (rows.length === 0) return ok({ deleted: 0, ids: [] })

  const chatId = resolveChatId(user.dbUserId)
  const botToken = resolveBotToken(user.dbUserId)
  const botApiBaseUrl = ''

  let deleted = 0
  const ids: string[] = []
  for (const row of rows) {
    const removed = deleteRecord(user.dbUserId, name, row.id, chatId, botToken, botApiBaseUrl)
    if (removed) {
      deleted++
      ids.push(row.id)
    }
  }
  const durable = await flushAccountSync(user.userId).catch(() => false)
  await logAction(user, 'delete', undefined, `table=${name} rows=${deleted} (bulk delete)`, 'api')
  return ok({ deleted, ids, durable })
}

/**
 * PATCH /api/v1/tables/:name/rows — bulk update by filter.
 * Body: the fields to merge ({$set: …} form also accepted). Applies to every
 * row matching the filters (or ALL rows with ?all=1). Returns the count.
 */
async function PATCH_handler(req: NextRequest, ctx: RouteContext) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { name } = await ctx.params

  const z = authorize(user, req, { scope: 'write', table: name })
  if (!z.ok) return authorizeFailResponse(z)

  let body: Record<string, unknown>
  try {
    body = (await req.json()) as Record<string, unknown>
  } catch {
    return fail('Expected a JSON body with the fields to update (or { $set: {...} }).', 400)
  }
  const patchFields = (body.$set && typeof body.$set === 'object' && !Array.isArray(body.$set)
    ? body.$set
    : body) as Record<string, unknown>
  if (Object.keys(patchFields).length === 0) return fail('Nothing to update — empty patch body.', 400)

  const filterCheck = parseFilters(req.nextUrl.searchParams)
  if (!filterCheck.ok) return fail(filterCheck.error, 400)
  const all = req.nextUrl.searchParams.get('all') === '1'
  if (filterCheck.filters.length === 0 && !all) {
    return fail('Bulk update needs a filter=… (or the explicit ?all=1 confirm).', 400)
  }

  let rows = await tableRows(user, name, false)
  if (!all) rows = applyFilters(rows, filterCheck.filters)
  if (rows.length === 0) return ok({ updated: 0, ids: [] })

  const schema = await loadSchema(user, name)
  const existing = schema ? await tableRows(user, name, false) : []

  let updated = 0
  const ids: string[] = []
  for (const row of rows) {
    if ('id' in patchFields || 'createdAt' in patchFields) continue // id/createdAt are immutable
    const current = await getKey(user, row.id, name)
    const currentFields = (current && typeof current.value === 'object' && current.value !== null && !Array.isArray(current.value)
      ? current.value
      : { value: current?.value }) as Record<string, unknown>
    const merged = { ...currentFields, ...patchFields }
    const validationErrors = validateRowAgainstSchema(schema, { id: row.id, ...merged }, existing, true)
    if (validationErrors.length > 0) {
      return fail(`Row "${row.id}" failed validation: ${validationErrors.join(' ')}`, 400, { code: 'schema_validation' })
    }
    // Upsert preserves createdAt (existing lookup) + large-value refs.
    upsertRecordsBulk(user.dbUserId, user.userId, [
      { collection: name, key: row.id, value: JSON.stringify(merged), valueType: 'json' },
    ])
    updated++
    ids.push(row.id)
  }
  const durable = await flushAccountSync(user.userId).catch(() => false)
  await logAction(user, 'set', undefined, `table=${name} rows=${updated} (bulk update)`, 'api')
  return ok({ updated, ids, durable })
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
export const DELETE = withAccount(DELETE_handler)
export const PATCH = withAccount(PATCH_handler)
