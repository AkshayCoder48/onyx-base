import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * /api/kv/{key} — direct re-export of the /api/keys/{key} handlers
 * (GET/PUT/PATCH/DELETE/HEAD). The catch-all path shape is mapped onto the
 * [key] param the inner route expects. Direct module call — an HTTP
 * self-forward from inside the request deadlocks the single-threaded dev
 * server (observed: HTTP 408 hang).
 */

import * as keysItemRoute from '../../keys/[key]/route'

type Ctx = { params: Promise<{ segments: string[] }> }
type ItemCtx = { params: Promise<{ key: string }> }

async function adapt(ctx: Ctx): Promise<ItemCtx> {
  const seg = ((await ctx.params) ?? {}).segments ?? []
  return { params: Promise.resolve({ key: seg[seg.length - 1] ?? '' }) }
}

async function GET_handler(req: NextRequest, ctx: Ctx) {
  return keysItemRoute.GET(req, await adapt(ctx))
}
async function PUT_handler(req: NextRequest, ctx: Ctx) {
  return keysItemRoute.PUT(req, await adapt(ctx))
}
async function PATCH_handler(req: NextRequest, ctx: Ctx) {
  return keysItemRoute.PATCH(req, await adapt(ctx))
}
async function DELETE_handler(req: NextRequest, ctx: Ctx) {
  return keysItemRoute.DELETE(req, await adapt(ctx))
}
async function HEAD_handler(req: NextRequest, ctx: Ctx) {
  return keysItemRoute.HEAD(req, await adapt(ctx))
}

export const GET = withAccount(GET_handler)
export const PUT = withAccount(PUT_handler)
export const PATCH = withAccount(PATCH_handler)
export const DELETE = withAccount(DELETE_handler)
export const HEAD = withAccount(HEAD_handler)
