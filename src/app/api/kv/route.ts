import { NextRequest } from 'next/server'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * /api/kv — PRD §8 KV alias root: GET list / POST set, direct re-export of
 * the /api/keys handlers (no HTTP self-forward — that deadlocks the dev
 * server). Per-key paths live in /api/kv/{key}; mget/bulk have their own
 * route files.
 */

import * as keysRoute from '../keys/route'

export const GET = keysRoute.GET
export const POST = keysRoute.POST
