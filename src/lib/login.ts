/** Turns a fresh Telegram authorization into an OnyxBase dashboard session. */
import { openAccount, runAs } from '@/lib/account'
import { createApiKey, listApiKeys, revokeApiKey } from '@/lib/data-store'
import type { Authorized } from '@/lib/mtproto/auth'
import { getUser, isAdminPhone, noteSignIn } from '@/lib/registry'

const SESSION_NAME = 'Dashboard session'
const KEEP_SESSIONS = 5

export async function completeLogin(auth: Authorized) {
  const account = openAccount(auth)
  const me = await account.conn.getMe(0)
  if ((await getUser(me.id))?.suspended) return null
  const apiKey = await runAs(account, true, async () => {
    const old = listApiKeys(account.userId)
      .filter((k) => k.name === SESSION_NAME && !k.revoked)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(KEEP_SESSIONS - 1)
    for (const k of old) revokeApiKey(account.userId, k.id)
    return createApiKey(account.userId, SESSION_NAME).key
  })
  await noteSignIn(me)
  return {
    apiKey,
    userId: account.publicId,
    name: `${me.firstName} ${me.lastName}`.trim() || me.username || account.publicId,
    username: me.username,
    isAdmin: isAdminPhone(me.phone),
  }
}
