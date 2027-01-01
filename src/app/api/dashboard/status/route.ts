import { NextRequest } from 'next/server'
import { withAccount } from '@/lib/account'
import { authenticateOrRespond, ok } from '@/lib/auth'
import { pingTelegram, MAX_UPLOAD_BYTES } from '@/lib/mtproto/files'

export const runtime = 'nodejs'

/** GET /api/dashboard/status — live MTProto reachability. */
export const GET = withAccount(async (req: NextRequest) => {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  return ok({
    telegram: await pingTelegram(),
    storage: 'saved_messages',
    customConfig: null,
    maxFileUploadBytes: MAX_UPLOAD_BYTES,
  })
})
