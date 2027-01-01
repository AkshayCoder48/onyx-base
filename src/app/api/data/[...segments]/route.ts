import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uerr } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── /api/data/* — the PRD §8 data-alias family ─────────────────────────────
 *
 * PRD §8: "/api/data/*" — JSON documents and collections. The document
 * surface maps onto the existing collections + keys engines via DIRECT
 * handler calls (an HTTP self-forward deadlocks the single-threaded dev
 * server — observed HTTP 408 hang):
 *
 *   /api/data                          → /api/collections         (GET list)
 *   /api/data { name }                  → POST /api/collections    (create)
 *   /api/data/{collection}             → /api/collections/{name}  (GET info / PATCH rename / DELETE)
 *   /api/data/{collection} { key, value } → POST /api/keys with collection (insert doc)
 *   /api/data/{collection}/{docId}      → /api/keys/{key} with ?collection= (GET/PUT/PATCH/DELETE/HEAD)
 */

import * as collectionsRoute from '../../collections/route'
import * as collectionItemRoute from '../../collections/[name]/route'
import * as keysRoute from '../../keys/route'
import * as keysItemRoute from '../../keys/[key]/route'

type Ctx = { params: Promise<{ segments: string[] }> }
type NameCtx = { params: Promise<{ name: string }> }
type KeyCtx = { params: Promise<{ key: string }> }

const nameCtx = (name: string): NameCtx => ({ params: Promise.resolve({ name }) })
const keyCtx = (key: string): KeyCtx => ({ params: Promise.resolve({ key }) })

/** Clone the request with `collection=<name>` merged into the query AND, for
 * JSON methods, into the parsed body (POST /api/keys reads the collection
 * from the body, GET/PUT read it from the query — cover both). */
async function withCollection(req: NextRequest, collection: string): Promise<NextRequest> {
  const url = new URL(req.url)
  url.searchParams.set('collection', collection)
  const headers = new Headers(req.headers)
  if (!['GET', 'HEAD', 'DELETE'].includes(req.method) && (req.headers.get('content-type') ?? '').includes('application/json')) {
    const body = await req.json().catch(() => ({})) as Record<string, unknown>
    const url2 = new NextRequest(url, { headers, body: JSON.stringify({ ...body, collection }), method: req.method })
    return url2
  }
  return new NextRequest(url, req)
}

const bad = (message: string) => uerr('VALIDATION_ERROR', message, 400)

async function GET_handler(req: NextRequest, ctx: Ctx) {
  const seg = ((await ctx.params) ?? {}).segments ?? []
  if (seg.length === 0) return collectionsRoute.GET(req)
  if (seg.length === 1) return collectionItemRoute.GET(req, nameCtx(seg[0]))
  return keysItemRoute.GET(await withCollection(req, seg[0]), keyCtx(seg[1]))
}

async function POST_handler(req: NextRequest, ctx: Ctx) {
  const seg = ((await ctx.params) ?? {}).segments ?? []
  if (seg.length === 0) return collectionsRoute.POST(req)
  if (seg.length === 1) return keysRoute.POST(await withCollection(req, seg[0]))
  return bad('Use PUT /api/data/{collection}/{docId} to replace a document.')
}

async function PUT_handler(req: NextRequest, ctx: Ctx) {
  const seg = ((await ctx.params) ?? {}).segments ?? []
  if (seg.length < 2) return bad('Path: /api/data/{collection}/{docId} for document replace.')
  return keysItemRoute.PUT(await withCollection(req, seg[0]), keyCtx(seg[1]))
}

async function PATCH_handler(req: NextRequest, ctx: Ctx) {
  const seg = ((await ctx.params) ?? {}).segments ?? []
  if (seg.length === 1) return collectionItemRoute.PATCH(req, nameCtx(seg[0]))
  if (seg.length >= 2) return keysItemRoute.PATCH(await withCollection(req, seg[0]), keyCtx(seg[1]))
  return bad('Path: /api/data/{collection} (rename) or /api/data/{collection}/{docId} (patch).')
}

async function DELETE_handler(req: NextRequest, ctx: Ctx) {
  const seg = ((await ctx.params) ?? {}).segments ?? []
  if (seg.length === 1) return collectionItemRoute.DELETE(req, nameCtx(seg[0]))
  if (seg.length >= 2) return keysItemRoute.DELETE(await withCollection(req, seg[0]), keyCtx(seg[1]))
  return bad('Path: /api/data/{collection} for delete.')
}

async function HEAD_handler(req: NextRequest, ctx: Ctx) {
  const seg = ((await ctx.params) ?? {}).segments ?? []
  if (seg.length >= 2) return keysItemRoute.HEAD(await withCollection(req, seg[0]), keyCtx(seg[1]))
  return collectionsRoute.GET(req)
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
export const PUT = withAccount(PUT_handler)
export const PATCH = withAccount(PATCH_handler)
export const DELETE = withAccount(DELETE_handler)
export const HEAD = withAccount(HEAD_handler)
