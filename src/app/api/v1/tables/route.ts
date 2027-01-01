import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, ok, fail } from '@/lib/auth'
import {
  listCollections,
  createCollectionName,
  upsertRecord,
  flushAccountSync,
  resolveChatId,
  resolveBotToken,
  isSystemCollection,
} from '@/lib/data-store'
import { listKeys, logAction } from '@/lib/kv'
import {
  SYSTEM_TABLES_COLLECTION,
  parseSchema,
  schemaToRecordValue,
  validateTableName,
} from '@/lib/tables'

export const runtime = 'nodejs'

/**
 * GET /api/v1/tables
 * Auth: Bearer kv_live_xxx
 *
 * Auto-generated table inventory: every table (V8 Fusion collection) the
 * authenticated account owns, with row counts and whether a schema is
 * declared. Generated from the live engine — no manual registration.
 */
async function GET_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const z = authorize(user, req, { scope: 'read' })
  if (!z.ok) return authorizeFailResponse(z)

  const collections = listCollections(user.dbUserId)
  // Include the schema flag from the `__tables__` system collection.
  const schemas = new Set<string>()
  const schemaRecords = await listKeys(user, SYSTEM_TABLES_COLLECTION).catch(() => [])
  for (const r of schemaRecords) schemas.add(r.key)
  const tables = collections
    .filter((c) => c.name !== SYSTEM_TABLES_COLLECTION && !isSystemCollection(c.name))
    .map((c) => ({
      name: c.name,
      rows: c.records,
      createdAt: c.createdAt,
      hasSchema: schemas.has(c.name),
    }))
  return ok({ tables, count: tables.length })
}

/**
 * POST /api/v1/tables — create a table.
 * Body: { "name": "users", "schema"?: { "columns": [...] } }
 *
 * The table is a V8 Fusion collection; the optional schema is stored as a
 * record in the reserved `__tables__` system collection, so the REST/GraphQL
 * generators pick it up automatically on every instance.
 */
async function POST_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  let body: Record<string, unknown>
  try {
    body = (await req.json()) as Record<string, unknown>
  } catch {
    return fail('Expected a JSON body: { name, schema? }.', 400)
  }

  const nameCheck = validateTableName(body.name)
  if (!nameCheck.ok) return fail(nameCheck.error, 400)
  const name = nameCheck.name

  const z = authorize(user, req, { scope: 'write', table: name })
  if (!z.ok) return authorizeFailResponse(z)

  const schemaCheck = parseSchema(name, body.schema)
  if (!schemaCheck.ok) return fail(schemaCheck.error, 400)

  const created = createCollectionName(user.dbUserId, name)
  if (!created.ok) return fail(created.error, 400)

  // Persist the schema (when declared) into the `__tables__` system row.
  if (schemaCheck.schema.columns.length > 0) {
    const chatId = resolveChatId(user.dbUserId)
    const botToken = resolveBotToken(user.dbUserId)
    const botApiBaseUrl = ''
    upsertRecord(user.dbUserId, user.userId, {
      collection: SYSTEM_TABLES_COLLECTION,
      key: name,
      value: schemaToRecordValue(schemaCheck.schema),
      valueType: 'json',
      chatId,
      botToken,
      botApiBaseUrl,
    })
  }

  // Durability: the collection-name entry + schema record ride the account
  // sync — wait (bounded) so the created table survives other instances.
  const durable = await flushAccountSync(user.userId).catch(() => false)

  await logAction(user, 'collection.create', undefined, `table=${name}${schemaCheck.schema.columns.length > 0 ? ' (schema declared)' : ''}`, 'api')

  return ok({ table: name, existed: created.existed, schema: schemaCheck.schema, durable }, { status: created.existed ? 200 : 201 })
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
