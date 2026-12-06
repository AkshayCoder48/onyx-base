import { withApiHandler } from '@/lib/with-api-handler'
import { perfSnapshot } from '@/lib/perf'
import { v7ChatStats } from '@/lib/v7/chat'
import { v8SyncStats } from '@/lib/v8/sync'

export const runtime = 'nodejs'

/**
 * GET /api/dashboard/diagnostics/perf (admin key required)
 *
 * Performance instrumentation snapshot (PRD §11 Monitoring):
 *   - metrics: per-operation latency distributions (p50/p95/p99/max) —
 *     op:v1.get, op:v1.set, op:v1.mget, op:v1.mset, op:v6.batch,
 *     tg-rtt:* (per Bot API method round-trip time).
 *   - counters: Telegram call counts by method, cache hit rates
 *     (cache:pinMicroHit / cache:pinTextHit / cache:getChatShared), sync
 *     coalescing stats (sync:coalescedWait / sync:trailingRound).
 *   - v7: the V7 Ignis chat-engine counters (syncs / seals / compactions /
 *     migrations / lazy rehydrates).
 *
 * Per-instance, in-memory, rolling window (256-sample reservoir per metric).
 * Nothing sensitive is recorded — no keys, no values, no tokens; only
 * operation names, phase names and durations.
 */
export const GET = withApiHandler({
  operation: 'diagnostics.perf.read',
  requireAuth: true,
  requireAdmin: true,
  handler: async (req, ctx) => {
    const snap = perfSnapshot()
    ctx.log({ stage: 'diagnostics.perf', metricCount: Object.keys(snap.metrics).length })
    return ctx.ok({
      ...snap,
      v7: v7ChatStats(),
      v8: v8SyncStats(),
      note: 'Per warm serverless instance. Rolling 256-sample reservoir per metric.',
    })
  },
})
