import { NextRequest } from 'next/server'
import { Api } from 'telegram/index.js'
import bigInt from 'big-integer'
import { withAccount } from '@/lib/account'
import { authenticateOrRespond, fail, ok } from '@/lib/auth'
import { currentContext } from '@/lib/mtproto/context'

export const runtime = 'nodejs'

/** Telegram devices/sessions of the signed-in account. */
export const GET = withAccount(async (req: NextRequest) => {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const r = await currentContext().account.conn.rpc('sessions', (c) => c.invoke(new Api.account.GetAuthorizations()))
  return ok({
    sessions: r.authorizations.map((a) => ({
      id: String(a.hash),
      current: !!a.current,
      device: a.deviceModel,
      app: `${a.appName} ${a.appVersion}`,
      country: a.country,
      lastActive: new Date(a.dateActive * 1000).toISOString(),
    })),
  })
})

/** DELETE ?id= — revoke another Telegram session. */
export const DELETE = withAccount(async (req: NextRequest) => {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const id = req.nextUrl.searchParams.get('id')
  if (!id || !/^-?\d+$/.test(id) || id === '0') return fail('A session id is required.')
  await currentContext().account.conn.rpc('revoke', (c) => c.invoke(new Api.account.ResetAuthorization({ hash: bigInt(id) })), { idempotent: false })
  return ok({ revoked: true })
})
