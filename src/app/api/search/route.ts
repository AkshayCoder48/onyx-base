import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/search?q=needle&collection=&tag=&limit= — full key search
 * (matches key name, JSON value contents and tags; `tag=` filters by tag).
 * This is the v3 advanced search, now in the unified namespace.
 */
async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const p = req.nextUrl.searchParams
  const q = p.get('q') ?? ''
  const tag = p.get('tag') ?? ''
  const collection = p.get('collection') ?? p.get('space') ?? undefined
  const limit = Math.min(Math.max(Number(p.get('limit') ?? 50), 1), 500)
  if (!q && !tag) return uerr('VALIDATION_ERROR', 'Provide `q` and/or `tag`.', 400)
  const { searchKeys } = await import('@/lib/db-features')
  const results = await searchKeys(cred.cred.user, { query: q, tag, collection, limit })
  return uok({ query: { q: q || null, tag: tag || null, collection: collection ?? null }, count: results.length, results })
}

/** POST /api/search — same via body { q, tag?, collection?, limit? }. */
async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const body = await (req.json().catch(() => ({}))) as Record<string, unknown>
  const q = String(body.q ?? '')
  const tag = String(body.tag ?? '')
  const collection = body.collection ? String(body.collection) : undefined
  const limit = Math.min(Math.max(Number(body.limit ?? 50), 1), 500)
  if (!q && !tag) return uerr('VALIDATION_ERROR', 'Provide `q` and/or `tag`.', 400)
  const { searchKeys } = await import('@/lib/db-features')
  const results = await searchKeys(cred.cred.user, { query: q, tag, collection, limit })
  return uok({ query: { q: q || null, tag: tag || null, collection: collection ?? null }, count: results.length, results })
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
