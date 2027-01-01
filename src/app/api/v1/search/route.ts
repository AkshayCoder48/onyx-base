import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { searchKeys } from '@/lib/db-features'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/v1/search?q=needle&tag=prod&collection=name&limit=50
 *
 * V3 advanced key search: matches on key name, JSON value contents and tags
 * (any hit qualifies; `matchedOn` tells you which). `tag=` filters by tag.
 */
async function GET_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const q = req.nextUrl.searchParams.get('q') ?? ''
  const tag = req.nextUrl.searchParams.get('tag') ?? ''
  const collection = req.nextUrl.searchParams.get('collection') || undefined
  const limit = Number(req.nextUrl.searchParams.get('limit') ?? 50)
  if (!q && !tag) return fail('Provide `q` and/or `tag`.', 400)

  const results = await searchKeys(user, { query: q, tag, collection, limit })
  return ok({
    query: { q: q || null, tag: tag || null, collection: collection ?? null },
    count: results.length,
    results,
  })
}

export const GET = withAccount(GET_handler)
