import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, ok, fail } from '@/lib/auth'
import { deleteCollection, resolveChatId, awaitDurabilityGate, maybeRehydrateAccount } from '@/lib/data-store'
import { logAction } from '@/lib/kv'
import { sendEventMessage } from '@/lib/telegram'

export const runtime = 'nodejs'
// maxDuration 60: the durability gates (20-25s server-side caps over the
// Telegram sync) must be allowed to COMPLETE. With the platform default
// (10-15s) Vercel aborted mid-gate requests (500/FUNCTION_INVOCATION_TIMEOUT),
// the client re-POSTed, and a single SET amplified into a minute-plus of
// retries. 60s is the Hobby-plan ceiling; the gates themselves stay bounded
// at 20-25s so the function normally returns in 2-4s.
export const maxDuration = 60

/**
 * DELETE /v1/collections/[name] — delete a collection and all its records.
 * Converges with the tip first (anti-stale-404) and waits for the pinned
 * drop before answering (honest `durable` flag).
 *
 * Auth: `Authorization: Bearer kv_live_…`
 */
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ name: string }> },
) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const { name } = await params

  const z = authorize(user, req, { scope: 'collections', collection: name })
  if (!z.ok) return authorizeFailResponse(z)

  if (name === 'default') return fail('The default collection cannot be deleted.', 400)

  const chatId = resolveChatId(user.dbUserId)
  await maybeRehydrateAccount(user.userId, { fresh: false }).catch(() => undefined)
  const removed = deleteCollection(user.dbUserId, name, chatId)
  if (removed === null) return fail('Collection not found.', 404)

  const durable = await awaitDurabilityGate(user.userId, `collection.delete:${name}`)
  await logAction(user, 'collection.delete', undefined, `name=${name}`, 'api')
  void sendEventMessage(
    {
      owner: user.userId,
      event: 'collection.delete',
      detail: `name=${name} (${removed} records)`,
      source: 'api',
      ts: Math.floor(Date.now() / 1000),
    },
    chatId,
  )
  return ok({ deleted: true, removed, durable })
}
