import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { deleteKey } from '@/lib/kv'
import { lastThrottleInfo } from '@/lib/telegram'

export const runtime = 'nodejs'
// maxDuration 60: the durability gates (20-25s server-side caps over the
// Telegram sync) must be allowed to COMPLETE. With the platform default
// (10-15s) Vercel aborted mid-gate requests (500/FUNCTION_INVOCATION_TIMEOUT),
// the client re-POSTed, and a single SET amplified into a minute-plus of
// retries. 60s is the Hobby-plan ceiling; the gates themselves stay bounded
// at 20-25s so the function normally returns in 2-4s.
export const maxDuration = 60

/**
 * DELETE /api/dashboard/records/[key]?collection=default
 */
export async function DELETE(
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
