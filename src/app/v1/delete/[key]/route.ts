import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, fail, ok } from '@/lib/auth'
import { deleteKey } from '@/lib/kv'
import { lastThrottleInfo } from '@/lib/mtproto/files'
import { perfLatency, perfStart } from '@/lib/perf'

export const runtime = 'nodejs'
// maxDuration 60: the durability gates (20-25s server-side caps over the
// Telegram sync) must be allowed to COMPLETE. With the platform default
// (10-15s) Vercel aborted mid-gate requests (500/FUNCTION_INVOCATION_TIMEOUT),
// the client re-POSTed, and a single SET amplified into a minute-plus of
// retries. 60s is the Hobby-plan ceiling; the gates themselves stay bounded
// at 20-25s so the function normally returns in 2-4s.
export const maxDuration = 60

/**
 * DELETE /v1/delete/[key]?collection=default
 * Auth: Authorization: Bearer kv_live_xxx
 */
async function DELETE_handler(
  req: NextRequest,
  { params }: { params: Promise<{ key: string }> },
) {
  const start = Date.now()
  const p = perfStart()
  const done = (res: Response): Response => {
    const durationMs = Date.now() - start
    perfLatency('op:v1.delete', durationMs)
    try {
      res.headers.set('Server-Timing', p.serverTiming())
    } catch {
      /* immutable-header runtimes: keep the log, skip the header */
    }
    console.log(
      JSON.stringify({
        t: new Date().toISOString(),
        route: '/v1/delete/[key]',
        method: 'DELETE',
        status: res.status,
        durationMs,
        key: keyLogName,
        collection,
        perf: p.report(),
      }),
    )
    return res
  }
  let keyLogName = ''
  let collection = 'default'

  p.span('auth')
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  p.end('auth')
  if ('errorResponse' in auth) return done(auth.errorResponse)
  const user = auth.user

  const { key } = await params
  collection = req.nextUrl.searchParams.get('collection') || 'default'
  keyLogName = key.slice(0, 120)

  const z = authorize(user, req, { scope: 'delete', collection })
  if (!z.ok) return done(authorizeFailResponse(z))

  p.span('op')
  const result = await deleteKey(user, key, collection, 'api')
  p.end('op')
  if (!result.removed) {
    return done(fail(`Key "${key}" not found in collection "${collection}".`, 404))
  }
  return done(ok({ deleted: true, key, collection, durable: result.durable, ...(result.durable ? {} : { throttle: lastThrottleInfo() ?? undefined }) }))
}

export const DELETE = withAccount(DELETE_handler)
