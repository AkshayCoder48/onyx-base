import { NextRequest } from 'next/server'
import { withAccount } from '@/lib/account'
import { authenticateOrRespond } from '@/lib/auth'
import { v7Ok } from '@/lib/http-cache'
import { currentContext } from '@/lib/mtproto/context'
import type { Account } from '@/lib/account'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** Change feed: 304 until the Saved Messages index revision moves. */
export const GET = withAccount(async (req: NextRequest) => {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const rev = (currentContext().account as Account).kv.revision
  return v7Ok({ rev, userId: auth.user.userId, format: 10 }, req.headers.get('if-none-match'))
})
