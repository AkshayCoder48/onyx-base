import { NextRequest } from 'next/server'
import { authenticate, ok, fail } from '@/lib/auth'
import { deleteCollection, resolveChatId, awaitDurabilityGate, maybeRehydrateAccount } from '@/lib/data-store'
import { logAction } from '@/lib/kv'
import { sendEventMessage } from '@/lib/telegram'

export const runtime = 'nodejs'

/** DELETE /api/dashboard/collections/[name] — delete a collection and its records.
 * DURABILITY GATE: waits for the pinned drop (bounded 22s) before responding
 * honestly (`durable` flag) — a delete that only landed in local memory could
 * resurrect after an instance recycle. */
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ name: string }> },
) {
  const user = await authenticate(req.headers.get('authorization'))
  if (!user) return fail('Unauthorized.', 401)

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
  return ok({ deleted: true, removed, durable })
}
