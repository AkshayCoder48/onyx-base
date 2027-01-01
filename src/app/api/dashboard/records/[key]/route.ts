import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { deleteKey, getKeyWithRehydrate } from '@/lib/kv'
import { lastThrottleInfo } from '@/lib/mtproto/files'

export const runtime = 'nodejs'
// maxDuration 60: the durability gates (20-25s server-side caps over the
// Telegram sync) must be allowed to COMPLETE. With the platform default
// (10-15s) Vercel aborted mid-gate requests (500/FUNCTION_INVOCATION_TIMEOUT),
// the client re-POSTed, and a single SET amplified into a minute-plus of
// retries. 60s is the Hobby-plan ceiling; the gates themselves stay bounded
// at 20-25s so the function normally returns in 2-4s.
export const maxDuration = 60

/**
 * GET /api/dashboard/records/[key]?collection=default — fetch one record.
 *
 * Converged (read-your-writes): a local miss blocks on a FRESH account
 * rehydrate before answering 404, so a key written milliseconds ago on
 * ANOTHER serverless instance reads correctly here. The route previously
 * exported only DELETE — every GET was a 405 Method Not Allowed.
 */
async function GET_handler(
  req: NextRequest,
  { params }: { params: Promise<{ key: string }> },
) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const { key } = await params
  const collection = req.nextUrl.searchParams.get('collection') || 'default'
  const record = await getKeyWithRehydrate(user, key, collection)
  if (!record) return fail(`Key "${key}" not found in collection "${collection}".`, 404)

  return ok({ record })
}

/**
 * DELETE /api/dashboard/records/[key]?collection=default
 */
async function DELETE_handler(
  req: NextRequest,
  { params }: { params: Promise<{ key: string }> },
) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const { key } = await params
  const collection = req.nextUrl.searchParams.get('collection') || 'default'
  const result = await deleteKey(user, key, collection, 'dashboard')
  if (!result.removed) return fail('Record not found.', 404)
  return ok({ deleted: true, durable: result.durable, ...(result.durable ? {} : { throttle: lastThrottleInfo() ?? undefined }) })
}

export const GET = withAccount(GET_handler)
export const DELETE = withAccount(DELETE_handler)
