import { NextRequest } from 'next/server'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * /api/hooks — PRD §8 webhook alias root. Direct handler re-export of
 * /api/webhooks (no HTTP self-forward — that deadlocks the dev server).
 */

import * as webhooksRoute from '../webhooks/route'

export const GET = webhooksRoute.GET
export const POST = webhooksRoute.POST
