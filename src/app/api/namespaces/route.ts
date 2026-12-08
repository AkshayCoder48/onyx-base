import { NextRequest } from 'next/server'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET  /api/namespaces — list namespaces (= spaces, the app-isolation unit).
 * POST /api/namespaces — create a namespace { name, description? }.
 * Per-namespace GET/transfer/DELETE live in the catch-all child.
 *
 * Direct handler delegation to /api/spaces (no HTTP self-forward — that
 * deadlocks the single-threaded dev server), with the response translated
 * to the PRD's namespace vocabulary.
 */

import * as spacesRoute from '../spaces/route'
import { uok } from '@/lib/unified-api'

export async function GET(req: NextRequest) {
  const res = await spacesRoute.GET(req)
  const body = await res.json().catch(() => null) as { success?: boolean; data?: { spaces?: Array<Record<string, unknown>> } } | null
  if (!body?.success) return res
  const spaces = body.data?.spaces ?? []
  return uok({
    namespaces: spaces.map((s) => ({ name: s.name ?? s.id, description: s.description ?? null, collections: s.collections ?? 0, records: s.records ?? 0 })),
    count: spaces.length,
    note: 'A namespace is a space: a named group of collections — the isolation unit between applications.',
  })
}

export async function POST(req: NextRequest) {
  const res = await spacesRoute.POST(req)
  const body = await res.json().catch(() => null) as { success?: boolean; data?: Record<string, unknown> } | null
  if (!body?.success) return res
  return uok({ namespace: body.data }, 201)
}
