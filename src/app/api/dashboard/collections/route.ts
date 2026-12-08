import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { v7Ok } from '@/lib/v7'
import { listCollections, createCollectionName, resolveChatId, awaitDurabilityGate, isSystemCollection } from '@/lib/data-store'
import { convergeAccountView } from '@/lib/kv'
import { logAction } from '@/lib/kv'
import { lastThrottleInfo, sendEventMessage } from '@/lib/telegram'

export const runtime = 'nodejs'
// maxDuration 60: the durability gates (20-25s server-side caps over the
// Telegram sync) must be allowed to COMPLETE. With the platform default
// (10-15s) Vercel aborted mid-gate requests (500/FUNCTION_INVOCATION_TIMEOUT),
// the client re-POSTed, and a single SET amplified into a minute-plus of
// retries. 60s is the Hobby-plan ceiling; the gates themselves stay bounded
// at 20-25s so the function normally returns in 2-4s.
export const maxDuration = 60

/** GET /api/dashboard/collections?fresh=1 — list collections with record counts.
 * Converges with the durable tip BEFORE answering (read-your-writes across
 * serverless instances — the old route served a stale local view, so a
 * refetch right after creating a collection could NOT include it and the UI
 * regressed: "collection creation broken"). `fresh=1` (the client's immediate
 * post-mutation refetch) forces a real tip check. */
export async function GET(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const forceFresh = req.nextUrl.searchParams.get('fresh') === '1'
  await convergeAccountView(user, { forceFresh })
  const collections = listCollections(user.dbUserId).filter((c) => !isSystemCollection(c.name))
  return v7Ok({
    collections: collections.map((c) => ({
      id: c.name, // collections are derived; use name as id
      name: c.name,
      records: c.records,
      createdAt: c.createdAt,
    })),
  }, req.headers.get('if-none-match'))
}

/** POST /api/dashboard/collections — create a collection. Body: { "name": "cache" }
 *
 * Persists the collection name so it shows up in the dashboard and the
 * record-creation dropdown even before any records are written to it.
 * Idempotent: re-creating an existing collection is a no-op success
 * (`existed: true` in the response distinguishes it).
 *
 * DURABILITY GATE: the response waits for the account sync to pin the
 * collection durably (bounded 22s) — the old route returned success in
 * ~300ms while the pin was still a debounced 1s away; a serverless freeze in
 * that window silently dropped the "created" collection.
 */
export async function POST(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const body = await req.json().catch(() => ({}))
  const name = (body.name as string)?.trim()
  if (!name) return fail('Collection name is required.', 400)

  const result = createCollectionName(user.dbUserId, name)
  if (!result.ok) return fail(result.error, 400)

  const durable = result.existed ? true : await awaitDurabilityGate(user.userId, `collection.create:${name}`)
  await logAction(user, 'collection.create', undefined, `name=${name}`, 'dashboard')
  void sendEventMessage(
    {
      owner: user.userId,
      event: 'collection.create',
      detail: `name=${name}`,
      source: 'dashboard',
      ts: Math.floor(Date.now() / 1000),
    },
    resolveChatId(user.dbUserId),
  )
  return ok({ collection: { id: name, name }, existed: result.existed, durable, ...(durable ? {} : { throttle: lastThrottleInfo() ?? undefined }) })
}
