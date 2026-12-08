import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, ok, fail } from '@/lib/auth'
import { listCollections, createCollectionName, resolveChatId, awaitDurabilityGate, isSystemCollection } from '@/lib/data-store'
import { convergeAccountView, logAction } from '@/lib/kv'
import { lastThrottleInfo, sendEventMessage } from '@/lib/telegram'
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
 * GET /v1/collections — list collections (with record counts). Converges with
 * the durable tip first (read-your-writes across serverless instances).
 * POST /v1/collections — create a collection. Body: { "name": "cache" }
 *
 * Auth: `Authorization: Bearer kv_live_…`
 */
export async function GET(req: NextRequest) {
  const start = Date.now()
  const p = perfStart()
  const done = (res: Response): Response => {
    perfLatency('op:v1.collections.list', Date.now() - start)
    try {
      res.headers.set('Server-Timing', p.serverTiming())
    } catch {
      /* immutable-header runtimes: keep the log, skip the header */
    }
    return res
  }
  p.span('auth')
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  p.end('auth')
  if ('errorResponse' in auth) return done(auth.errorResponse)
  const user = auth.user

  const z = authorize(user, req, { scope: 'collections' })
  if (!z.ok) return authorizeFailResponse(z)

  p.span('op')
  await convergeAccountView(user)
  const collections = listCollections(user.dbUserId).filter((c) => !isSystemCollection(c.name))
  p.end('op')
  return done(ok({
    collections: collections.map((c) => ({
      id: c.name,
      name: c.name,
      records: c.records,
      createdAt: c.createdAt,
    })),
    count: collections.length,
  }))
}

export async function POST(req: NextRequest) {
  const start = Date.now()
  const p = perfStart()
  const done = (res: Response): Response => {
    perfLatency('op:v1.collections.create', Date.now() - start)
    try {
      res.headers.set('Server-Timing', p.serverTiming())
    } catch {
      /* immutable-header runtimes: keep the log, skip the header */
    }
    console.log(
      JSON.stringify({
        t: new Date().toISOString(),
        route: '/v1/collections',
        method: 'POST',
        status: res.status,
        durationMs: Date.now() - start,
        collection: nameLog,
        perf: p.report(),
      }),
    )
    return res
  }
  let nameLog = ''
  p.span('auth')
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  p.end('auth')
  if ('errorResponse' in auth) return done(auth.errorResponse)
  const user = auth.user

  const body = await req.json().catch(() => ({}))
  const name = (body.name as string)?.trim()
  if (!name) return done(fail('Collection name is required.', 400))
  nameLog = name.slice(0, 120)

  const z = authorize(user, req, {
    scope: 'collections',
    collection: name,
    bytesWritten: Buffer.byteLength(JSON.stringify(body)),
  })
  if (!z.ok) return done(authorizeFailResponse(z))

  const result = createCollectionName(user.dbUserId, name)
  if (!result.ok) return done(fail(result.error, 400))

  // DURABILITY GATE: the pin lands before we answer (bounded 22s, honest
  // `durable` flag) — matches the SET contract ("return success only after
  // the database operation completes").
  p.span('op')
  const durable = result.existed ? true : await awaitDurabilityGate(user.userId, `collection.create:${name}`)
  p.end('op')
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
  return done(ok({ collection: { id: name, name }, existed: result.existed, durable, ...(durable ? {} : { throttle: lastThrottleInfo() ?? undefined }) }))
}
