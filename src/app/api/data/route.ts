import { NextRequest } from 'next/server'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * /api/data — PRD §8 data-alias root. GET lists collections; POST { name }
 * creates one (both delegate to /api/collections). Document ops live under
 * /api/data/{collection} and /api/data/{collection}/{docId}.
 */

import * as collectionsRoute from '../collections/route'

export const GET = collectionsRoute.GET
export const POST = collectionsRoute.POST
