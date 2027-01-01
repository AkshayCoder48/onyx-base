import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, ok, fail } from '@/lib/auth'
import {
  listCollections,
  deleteCollection,
  findRecord,
  deleteRecord,
  flushAccountSync,
  resolveChatId,
  resolveBotToken,
} from '@/lib/data-store'
import { logAction, getKey } from '@/lib/kv'
import { SYSTEM_TABLES_COLLECTION, parseSchemaFromRecordValue } from '@/lib/tables'

export const runtime = 'nodejs'

type RouteContext = { params: Promise<{ name: string }> }

/**
 * GET /api/v1/tables/:name — table detail (auto-generated).
 * Returns row count, schema (when declared), and createdAt.
 */
async function GET_handler(req: NextRequest, ctx: RouteContext) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { name } = await ctx.params

  const z = authorize(user, req, { scope: 'read', table: name })
  if (!z.ok) return authorizeFailResponse(z)

  const cols = listCollections(user.dbUserId)
  const col = cols.find((c) => c.name === name)
  if (!col) return fail(`Table "${name}" does not exist.`, 404)

  const schemaRecord = await getKey(user, name, SYSTEM_TABLES_COLLECTION)
  const schema = schemaRecord ? parseSchemaFromRecordValue(schemaRecord.value) : null

  return ok({
    table: name,
    rows: col.records,
    createdAt: col.createdAt,
    schema: schema && schema.columns.length > 0 ? schema : null,
  })
}

/**
 * DELETE /api/v1/tables/:name — drop the table (all rows + schema record).
 * Mirrors deleteCollection: engine drop + Telegram mirror.
 */
async function DELETE_handler(req: NextRequest, ctx: RouteContext) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { name } = await ctx.params

  const z = authorize(user, req, { scope: 'delete', table: name })
  if (!z.ok) return authorizeFailResponse(z)

  const chatId = resolveChatId(user.dbUserId)
  const botToken = resolveBotToken(user.dbUserId)
  const botApiBaseUrl = ''

  // Drop the schema row first (so a dropped table leaves no schema ghost).
  const schemaRecord = findRecord(user.dbUserId, SYSTEM_TABLES_COLLECTION, name)
  if (schemaRecord) {
    deleteRecord(user.dbUserId, SYSTEM_TABLES_COLLECTION, name, chatId, botToken, botApiBaseUrl)
  }

  const removed = deleteCollection(user.dbUserId, name, chatId, botToken, botApiBaseUrl)
  if (removed === null) return fail(`Table "${name}" does not exist.`, 404)

  const durable = await flushAccountSync(user.userId).catch(() => false)
  await logAction(user, 'collection.delete', undefined, `table=${name} rows=${removed}`, 'api')
  return ok({ deleted: true, table: name, rowsRemoved: removed, durable })
}

export const GET = withAccount(GET_handler)
export const DELETE = withAccount(DELETE_handler)
