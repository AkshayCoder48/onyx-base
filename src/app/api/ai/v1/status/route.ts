/**
 * GET /api/ai/v1/status — gateway health snapshot (R-12).
 *
 * Per-provider health (status, success rate, latency, model counts) +
 * per-model health, all from the in-memory catalog + health service — no
 * upstream traffic, no DB read. Cheap to call.
 */

import { NextRequest, NextResponse } from 'next/server'
import { catalogStore, metricsService } from '@/lib/ai/gateway'
import { ensureGateway } from '@/lib/ai/gateway/route-helpers'
import { withCors, corsPreflight } from '@/lib/ai/api/cors'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 10

export async function GET(req: NextRequest) {
  await ensureGateway()
  const providerFilter = req.nextUrl.searchParams.get('provider')
  const includeOffline = req.nextUrl.searchParams.get('include_offline') === 'true'

  const { models } = catalogStore.getCatalog()
  const providers = catalogStore.listProviders()

  const providerEntries: Array<Record<string, unknown>> = []
  for (const p of providers) {
    if (providerFilter && p !== providerFilter) continue
    const pm = models.filter((m) => m.providerId === p)
    const health = catalogStore.getProviderHealth(p)
    providerEntries.push({
      id: p,
      models: pm.length,
      active_models: pm.filter((m) => m.status === 'active').length,
      status: health?.status ?? 'unknown',
      success_rate: health?.successRate ?? null,
      latency_ms: health?.latencyMs ?? null,
      last_checked: health?.lastChecked ?? null,
      message: health?.message ?? null,
    })
  }

  const modelEntries = models
    .filter((m) => (providerFilter ? m.providerId === providerFilter : true))
    .filter((m) => (includeOffline ? true : m.status !== 'offline'))
    .map((m) => {
      const h = catalogStore.getModelHealth(m.id)
      return {
        id: m.id,
        provider: m.providerId,
        status: h?.status ?? m.status,
        failure_count: h?.failureCount ?? 0,
        latency_ms: h?.latencyMs ?? null,
        last_success: h?.lastSuccess ?? null,
        last_failure: h?.lastFailure ?? null,
      }
    })

  const metrics = metricsService.getMetrics()
  const healthy = models.filter((m) => m.status === 'active').length

  return withCors(
    NextResponse.json({
      ok: true,
      gateway: {
        total_models: models.length,
        healthy_models: healthy,
        providers: providers.length,
        overall_success_rate: metrics.successRate,
        total_requests: metrics.requests,
        total_errors: metrics.errors,
        streaming_requests: metrics.streamingRequests,
        average_ttft_ms: metrics.averageTtftMs,
        average_latency_ms: metrics.averageLatencyMs,
      },
      providers: providerEntries,
      models: modelEntries.slice(0, 500),
      note: 'Health data is in-memory per instance; provider checks are cached and rate-limited upstream.',
    }),
  )
}

export async function OPTIONS() {
  return corsPreflight()
}
