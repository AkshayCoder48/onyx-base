import { withPublicApiHandler } from '@/lib/with-api-handler'
import { isTelegramConfigured } from '@/lib/mtproto/files'
import { metrics, poolSize } from '@/lib/mtproto/core'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** Liveness + configuration. Per-account reachability: /api/dashboard/status. */
export const GET = withPublicApiHandler('health.check', async (_req, ctx) => {
  const configured = isTelegramConfigured() && (process.env.ONYXBASE_SESSION_SECRET?.length ?? 0) >= 32
  return ctx.ok({
    status: configured ? 'healthy' : 'degraded',
    version: '10.0.0',
    architecture: 'mtproto-saved-messages-kv',
    components: { api: 'healthy', telegram: configured ? 'configured' : 'missing_configuration' },
    connections: poolSize(),
    rpc: { calls: metrics.rpc, errors: metrics.errors, floodWaits: metrics.floodWaits },
  })
})
