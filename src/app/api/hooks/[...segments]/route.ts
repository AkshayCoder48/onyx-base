import { NextRequest } from 'next/server'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * /api/hooks/{id} — direct re-export of /api/webhooks/{id} handlers
 * (GET / PATCH / POST test / DELETE), mapping the catch-all path onto the
 * [id] param the inner route expects.
 */

import * as webhooksItemRoute from '../../webhooks/[id]/route'

type Ctx = { params: Promise<{ segments: string[] }> }
type IdCtx = { params: Promise<{ id: string }> }

async function adapt(ctx: Ctx): Promise<IdCtx> {
  const seg = ((await ctx.params) ?? {}).segments ?? []
  return { params: Promise.resolve({ id: seg[seg.length - 1] ?? '' }) }
}

export async function GET(req: NextRequest, ctx: Ctx) {
  return webhooksItemRoute.GET(req, await adapt(ctx))
}
export async function PATCH(req: NextRequest, ctx: Ctx) {
  return webhooksItemRoute.PATCH(req, await adapt(ctx))
}
export async function POST(req: NextRequest, ctx: Ctx) {
  return webhooksItemRoute.POST(req, await adapt(ctx))
}
export async function DELETE(req: NextRequest, ctx: Ctx) {
  return webhooksItemRoute.DELETE(req, await adapt(ctx))
}
