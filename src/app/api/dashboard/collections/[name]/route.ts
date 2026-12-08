import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { deleteCollection, resolveChatId, awaitDurabilityGate, maybeRehydrateAccount } from '@/lib/data-store'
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

/** DELETE /api/dashboard/collections/[name] — delete a collection and its records.
 * DURABILITY GATE: waits for the pinned drop (bounded 22s) before responding
 * honestly (`durable` flag) — a delete that only landed in local memory could
 * resurrect after an instance recycle. */
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ name: string }> },
) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const { name } = await params
  if (name === 'default') return fail('The default collection cannot be deleted.', 400)

  const chatId = resolveChatId(user.dbUserId)
  // Converge first: a stale instance may not know the collection exists (a
  // create pinned by another instance seconds ago would 404 here).
  await maybeRehydrateAccount(user.userId, { fresh: false }).catch(() => undefined)
  const removed = deleteCollection(user.dbUserId, name, chatId)
  if (removed === null) return fail('Collection not found.', 404)

  const durable = await awaitDurabilityGate(user.userId, `collection.delete:${name}`)
  await logAction(user, 'collection.delete', undefined, `name=${name}`, 'dashboard')
  void sendEventMessage(
    {
      owner: user.userId,
      event: 'collection.delete',
      detail: `name=${name} (${removed} records)`,
      source: 'dashboard',
      ts: Math.floor(Date.now() / 1000),
    },
    chatId,
  )
  return ok({ deleted: true, removed, durable, ...(durable ? {} : { throttle: lastThrottleInfo() ?? undefined }) })
}
