import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Namespaces API (PRD §1: "Namespaces — isolate data between
 *    applications") ──────────────────────────────────────────────────────────
 *
 * In OnyxBase the isolation unit between applications is the SPACE (a named
 * group of collections). This surface exposes spaces AS namespaces with the
 * PRD's vocabulary, backed by the existing space engine — no new storage
 * semantics, one concept.
 *
 * GET    /api/namespaces                 — list namespaces (= spaces) with counts.
 * POST   /api/namespaces                 — create { name, description? }.
 * GET    /api/namespaces/{name}          — one namespace: collections + counts.
 * DELETE /api/namespaces/{name}          — delete (?purge=1 drops data).
 * POST   /api/namespaces/{name}/transfer — move a collection into this
 *                                          namespace { collection } (re-keyed).
 *
 * Reads/deletes forward to /api/spaces (same engine, response vocabulary
 * translated to "namespace"); transfer is implemented here.
 */

type Ctx = { params: Promise<{ segments: string[] }> }

import * as spacesRoute from '../../spaces/route'
import * as spacesItemRoute from '../../spaces/[id]/route'

type IdCtx = { params: Promise<{ id: string }> }
const idCtx = (id: string): IdCtx => ({ params: Promise.resolve({ id }) })

async function forward(req: NextRequest, target: string): Promise<Response> {
  // Direct handler call (an HTTP self-forward deadlocks the dev server).
  // target is /api/spaces or /api/spaces/{id}.
  if (target === '/api/spaces') {
    if (req.method === 'GET') return spacesRoute.GET(req)
    if (req.method === 'POST') return spacesRoute.POST(req)
  }
  const id = decodeURIComponent(target.replace('/api/spaces/', ''))
  if (req.method === 'GET') return spacesItemRoute.GET(req, idCtx(id))
  if (req.method === 'DELETE') return spacesItemRoute.DELETE(req, idCtx(id))
  return uerr('VALIDATION_ERROR', 'Unsupported namespace delegation.', 400)
}

async function GET_handler(req: NextRequest, ctx: Ctx) {
  const seg = ((await ctx.params) ?? {}).segments ?? []
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  if (seg.length === 0) {
    const res = await forward(req, '/api/spaces')
    const body = await res.json().catch(() => null) as { success?: boolean; data?: { spaces?: Array<Record<string, unknown>> } } | null
    if (!body?.success) return res
    const spaces = body.data?.spaces ?? []
    return uok({
      namespaces: spaces.map((s) => ({ name: s.name ?? s.id, description: s.description ?? null, collections: s.collections ?? 0, records: s.records ?? 0 })),
      count: spaces.length,
      note: 'A namespace is a space: a named group of collections — the isolation unit between applications.',
    })
  }
  if (seg.length === 1) {
    const res = await forward(req, `/api/spaces/${encodeURIComponent(seg[0])}`)
    const body = await res.json().catch(() => null) as { success?: boolean; data?: Record<string, unknown> } | null
    if (!body?.success) return res
    return uok({
      namespace: seg[0],
      description: body.data?.description ?? null,
      collections: body.data?.collections ?? [],
      collectionCount: body.data?.collectionCount ?? 0,
      records: body.data?.recordCount ?? 0,
    })
  }
  return uerr('VALIDATION_ERROR', 'Path: /api/namespaces/{name} or /api/namespaces/{name}/transfer.', 400)
}

async function POST_handler(req: NextRequest, ctx: Ctx) {
  const seg = ((await ctx.params) ?? {}).segments ?? []
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res

  // Transfer: move a collection into this namespace (PRD: app isolation).
  // Re-keys records into "<namespace>.<collection>" (the same flow PATCH
  // /api/collections/{name} uses for renames).
  if (seg.length === 2 && seg[1] === 'transfer') {
    const body = await jsonBody(req)
    const collection = String(body.collection ?? '').trim()
    if (!collection) return uerr('VALIDATION_ERROR', 'Field `collection` is required.', 400)
    if (collection === 'default') return uerr('VALIDATION_ERROR', 'The default collection has no namespace.', 400)
    const target = seg[0]
    const to = `${target}.${collection.split('.').pop()}`
    if (collection === to) return uerr('VALIDATION_ERROR', 'Collection already lives in that namespace.', 400)
    const { listKeys, setKeysBulk, deleteKey } = await import('@/lib/kv')
    const items = await listKeys(cred.cred.user, collection)
    if (items.length === 0) return uerr('COLLECTION_NOT_FOUND', `Collection "${collection}" not found (or empty).`, 404)
    const entries = items.map((i) => ({ key: i.key, collection: to, value: i.value, tags: i.tags ?? null }))
    const r = await setKeysBulk(cred.cred.user, entries as never, 'namespace-transfer')
    for (const i of items) await deleteKey(cred.cred.user, i.key, collection, 'namespace-transfer')
    const moved = r.results.filter((x) => x.ok).length
    return uok({ transferred: true, collection, from: collection.split('.')[0] || 'default', to: target, moved, failed: r.results.length - moved, durable: r.durable })
  }
  if (seg.length === 0) {
    const res = await forward(req, '/api/spaces')
    const body = await res.json().catch(() => null) as { success?: boolean; data?: Record<string, unknown> } | null
    if (!body?.success) return res
    return uok({ namespace: body.data }, 201)
  }
  return uerr('VALIDATION_ERROR', 'Path: POST /api/namespaces (create) or /api/namespaces/{name}/transfer.', 400)
}

async function DELETE_handler(req: NextRequest, ctx: Ctx) {
  const seg = ((await ctx.params) ?? {}).segments ?? []
  if (seg.length !== 1) return uerr('VALIDATION_ERROR', 'Path: /api/namespaces/{name}.', 400)
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const res = await forward(req, `/api/spaces/${encodeURIComponent(seg[0])}`)
  const body = await res.json().catch(() => null) as { success?: boolean; data?: Record<string, unknown> } | null
  if (!body?.success) return res
  return uok({
    deleted: body.data?.deleted ?? false,
    purged: body.data?.purged ?? false,
    collectionsRemoved: body.data?.collectionsRemoved ?? 0,
    recordsDeleted: body.data?.recordsDeleted ?? 0,
  })
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
export const DELETE = withAccount(DELETE_handler)
