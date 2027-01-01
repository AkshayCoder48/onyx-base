import { withPublicApiHandler } from '@/lib/with-api-handler'
import type { ComponentStatus, HealthResponse } from '@/lib/health'
import { isTelegramConfigured } from '@/lib/mtproto/files'
import { metrics, poolSize } from '@/lib/mtproto/core'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Liveness + configuration. Per-account reachability: /api/dashboard/status.
 * Public, so it never talks to Telegram: `database` and `telegram` report
 * whether the server is configured, and the detail strings say so.
 * Response shape: `HealthResponse` in @/lib/health.
 */
export const GET = withPublicApiHandler('health.check', async (_req, ctx) => {
  const started = Date.now()
  const configured = isTelegramConfigured() && (process.env.ONYXBASE_SESSION_SECRET?.length ?? 0) >= 32
  const backend: ComponentStatus = configured ? 'healthy' : 'unhealthy'
  const health: Omit<HealthResponse, 'ok' | 'requestId'> = {
    status: configured ? 'healthy' : 'degraded',
    components: {
      api: 'healthy',
      database: backend,
      telegram: backend,
      realtime: configured ? 'healthy' : 'degraded',
    },
    details: {
      api: 'this Next.js process',
      database: configured ? 'Saved Messages KV configured' : 'missing server configuration',
      telegram: configured ? 'MTProto configured' : 'missing server configuration',
      realtime: 'change-feed polling',
    },
    timestamp: new Date().toISOString(),
    elapsedMs: Date.now() - started,
  }
  return ctx.ok({
    ...health,
    version: '10.0.0',
    architecture: 'mtproto-saved-messages-kv',
    connections: poolSize(),
    rpc: { calls: metrics.rpc, errors: metrics.errors, floodWaits: metrics.floodWaits },
  })
})
