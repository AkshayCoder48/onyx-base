/**
 * GET /api/ai/v1/providers — provider directory.
 *
 * Lists every integrated provider with its internal display name + honest
 * upstream identity (third-party infrastructure is never misrepresented as
 * Onyx-owned), model counts and health.
 */

import { NextRequest, NextResponse } from 'next/server'
import { catalogStore } from '@/lib/ai/gateway'
import { ensureGateway } from '@/lib/ai/gateway/route-helpers'
import { PROVIDER_INFO } from '@/lib/ai/providers/registry'
import { withCors, corsPreflight } from '@/lib/ai/api/cors'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 10

export async function GET(_req: NextRequest) {
  await ensureGateway()
  const { models } = catalogStore.getCatalog()
  const providers = catalogStore.listProviders()
  const entries = providers.map((p) => {
    const info = PROVIDER_INFO[p as keyof typeof PROVIDER_INFO]
    const pm = models.filter((m) => m.providerId === p)
    const health = catalogStore.getProviderHealth(p)
    return {
      id: p,
      name: info?.name ?? p,
      description: info?.description ?? null,
      models: pm.length,
      active_models: pm.filter((m) => m.status === 'active').length,
      status: health?.status ?? 'unknown',
      upstream_identity: 'third-party free community service (not Onyx infrastructure)',
    }
  })
  return withCors(NextResponse.json({ object: 'list', data: entries }))
}

export async function OPTIONS() {
  return corsPreflight()
}
