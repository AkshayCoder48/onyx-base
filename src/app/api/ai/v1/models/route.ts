/**
 * GET /api/ai/v1/models — OpenAI-compatible model listing.
 *
 * The public surface is the ONYX FLEET (onyx-* ids, clean display names);
 * `?all=true` adds the underlying provider catalog for debugging. Every
 * entry carries capability names so OpenAI clients can filter tool-capable /
 * stream-capable models before sending a request.
 *
 * Auth: anonymous is allowed (the upstream providers are legitimately free
 * and keyless); an OnyxBase account key is accepted and usage is tracked
 * when present. A present-but-invalid key is rejected (401) rather than
 * silently degrading to anonymous.
 */

import { NextRequest, NextResponse } from 'next/server'
import { catalogStore } from '@/lib/ai/gateway'
import { isDelistedModel } from '@/lib/ai/gateway/delisted'
import { ensureGateway } from '@/lib/ai/gateway/route-helpers'
import { withCors, corsPreflight } from '@/lib/ai/api/cors'
import { FLEET_MODELS, FLEET_PROVIDER_NAME } from '@/lib/ai/onyx/fleet'
import { fleetFamily } from '@/lib/ai/onyx/families'
import { findNativeModel } from '@/lib/ai/native-catalog'
import { resolveAiAuth } from '@/lib/ai/auth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 30

const CREATED_EPOCH = Math.floor(Date.now() / 1000)

/** Capabilities a model entry advertises (the honest subset we know). */
function capabilityList(caps: { streaming: boolean; tools: boolean; vision: boolean; webSearch: boolean; systemPrompt: boolean; multiTurn: boolean }): string[] {
  const out: string[] = []
  if (caps.streaming) out.push('streaming')
  if (caps.tools) out.push('tools')
  if (caps.systemPrompt) out.push('system_prompt')
  if (caps.multiTurn) out.push('multi_turn')
  if (caps.vision) out.push('vision')
  if (caps.webSearch) out.push('web_search')
  return out
}

/** One fleet entry → the OpenAI-shaped model object. */
function fleetItem(f: (typeof FLEET_MODELS)[number]) {
  const fam = fleetFamily(f.family)
  const native = findNativeModel(f.route)
  const caps = native
    ? capabilityList({
        streaming: native.capabilities.streaming,
        tools: native.capabilities.tools,
        vision: native.capabilities.vision,
        webSearch: native.capabilities.webSearch,
        systemPrompt: native.capabilities.systemPrompt,
        multiTurn: native.capabilities.multiTurn,
      })
    : ['streaming', 'system_prompt', 'multi_turn']
  return {
    id: f.id,
    object: 'model' as const,
    created: CREATED_EPOCH,
    owned_by: FLEET_PROVIDER_NAME,
    // Fleet metadata (the PRD's ten-family registry).
    name: f.name,
    provider: FLEET_PROVIDER_NAME,
    family: f.family,
    familyName: fam?.name ?? null,
    variant: f.variant ?? null,
    version: f.version ?? null,
    release_order: f.releaseOrder,
    category: f.category,
    content_classification: f.contentClassification,
    status: 'healthy' as const,
    aliases: f.legacyIds,
    uncensored: f.uncensored,
    thinking: f.thinking ?? false,
    capabilities: caps,
    context_window: native?.contextWindow ?? null,
  }
}

export async function GET(req: NextRequest) {
  const auth = await resolveAiAuth(req).catch(() => null)
  if (auth?.invalid) {
    return withCors(
      NextResponse.json(
        { error: { message: 'Invalid API key.', type: 'invalid_request_error', code: 'invalid_api_key' } },
        { status: 401 },
      ),
    )
  }
  await ensureGateway()
  const showAll = req.nextUrl.searchParams.get('all') === 'true'

  const data: Record<string, unknown>[] = []
  for (const f of FLEET_MODELS) data.push(fleetItem(f))

  if (showAll) {
    const { models } = catalogStore.getCatalog()
    for (const m of models) {
      if (m.status === 'offline') continue
      if (isDelistedModel(m.id)) continue
      data.push({
        id: m.id,
        object: 'model',
        created: CREATED_EPOCH,
        owned_by: m.providerName || m.providerId,
        name: m.name,
        provider: m.providerId,
        upstream: m.upstreamId,
        status: m.status,
        capabilities: capabilityList({
          streaming: m.capabilities.streaming,
          tools: m.capabilities.tools,
          vision: m.capabilities.vision,
          webSearch: false,
          systemPrompt: true,
          multiTurn: true,
        }),
        context_window: m.metadata?.contextWindow ?? null,
      })
    }
  }

  return withCors(NextResponse.json({ object: 'list', data }))
}

export async function OPTIONS() {
  return corsPreflight()
}
