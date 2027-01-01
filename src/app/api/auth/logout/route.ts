import { NextRequest } from 'next/server'
import { Api } from 'telegram/index.js'
import { commitAccount, forgetAccount, withAccount, type Account } from '@/lib/account'
import { authenticateOrRespond, ok } from '@/lib/auth'
import { revokeApiKey } from '@/lib/data-store'
import { currentContext } from '@/lib/mtproto/context'

export const runtime = 'nodejs'

/**
 * POST { revokeTelegram?: boolean }. Default: revoke this dashboard session.
 * revokeTelegram: terminate the Telegram authorization (kills every API key
 * and public link created from it).
 */
export const POST = withAccount(async (req: NextRequest) => {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const { revokeTelegram } = await req.json().catch(() => ({ revokeTelegram: false }))
  const account = currentContext().account as Account
  revokeApiKey(auth.user.dbUserId, auth.user.apiKeyId)
  await commitAccount(account)
  if (revokeTelegram) {
    await account.conn.rpc('logOut', (c) => c.invoke(new Api.auth.LogOut()), { idempotent: false })
    forgetAccount(account)
  }
  return ok({ signedOut: true, telegramRevoked: !!revokeTelegram })
})
