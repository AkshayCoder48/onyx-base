import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, ok, fail } from '@/lib/auth'
import { listCollections, createCollectionName, resolveChatId, awaitDurabilityGate } from '@/lib/data-store'
import { convergeAccountView, logAction } from '@/lib/kv'
import { sendEventMessage } from '@/lib/telegram'

export const runtime = 'nodejs'

/**
 * GET /v1/collections — list collections (with record counts). Converges with
 * the durable tip first (read-your-writes across serverless instances).
 * POST /v1/collections — create a collection. Body: { "name": "cache" }
 *
 * Auth: `Authorization: Bearer kv_live_…`
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const z = authorize(user, req, { scope: 'collections' })
  if (!z.ok) return authorizeFailResponse(z)

  await convergeAccountView(user)
  const collections = listCollections(user.dbUserId)
  return ok({
    collections: collections.map((c) => ({
      id: c.name,
      name: c.name,
      records: c.records,
      createdAt: c.createdAt,
    })),
    count: collections.length,
  })
}

export async function POST(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const body = await req.json().catch(() => ({}))
  const name = (body.name as string)?.trim()
  if (!name) return fail('Collection name is required.', 400)

  const z = authorize(user, req, {
    scope: 'collections',
    collection: name,
    bytesWritten: Buffer.byteLength(JSON.stringify(body)),
  })
  if (!z.ok) return authorizeFailResponse(z)

  const result = createCollectionName(user.dbUserId, name)
  if (!result.ok) return fail(result.error, 400)

  // DURABILITY GATE: the pin lands before we answer (bounded 22s, honest
  // `durable` flag) — matches the SET contract ("return success only after
  // the database operation completes").
  const durable = result.existed ? true : await awaitDurabilityGate(user.userId, `collection.create:${name}`)
  await logAction(user, 'collection.create', undefined, `name=${name}`, 'api')
  void sendEventMessage(
    {
      owner: user.userId,
      event: 'collection.create',
      detail: `name=${name}`,
      source: 'api',
      ts: Math.floor(Date.now() / 1000),
    },
    resolveChatId(user.dbUserId),
  )
  return ok({ collection: { id: name, name }, existed: result.existed, durable })
}
