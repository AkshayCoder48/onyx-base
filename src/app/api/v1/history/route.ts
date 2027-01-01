import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { listHistory, restoreHistoryVersion } from '@/lib/db-features'

export const runtime = 'nodejs'
export const maxDuration = 60

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/**
 * GET /api/v1/history?collection=default&key=k&limit=10 — version ring for
 * a key (latest superseded values first, capped at 10).
 */
async function GET_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const collection = req.nextUrl.searchParams.get('collection') || 'default'
  const key = req.nextUrl.searchParams.get('key') || ''
  if (!key) return fail('`key` is required.', 400)
  const versions = await listHistory(user, collection, key)
  const limit = Math.min(Math.max(1, Number(req.nextUrl.searchParams.get('limit') ?? 10)), 10)
  return ok({
    collection,
    key,
    versions: versions.slice(0, limit).map((v, i) => ({
      index: i,
      value: safeParse(v.value),
      valueType: v.valueType,
      savedAt: v.savedAt,
      recordUpdatedAt: v.updatedAt,
    })),
    total: versions.length,
  })
}

/**
 * POST /api/v1/history { collection, key, versionIndex } — restore a
 * previous value of a key (durable write; the restore itself is versioned).
 */
async function POST_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const body = await req.json().catch(() => ({}))
  const collection = (typeof body.collection === 'string' && body.collection.trim()) || 'default'
  const key = typeof body.key === 'string' ? body.key.trim() : ''
  const versionIndex = Number(body.versionIndex)
  if (!key) return fail('`key` is required.', 400)
  if (!Number.isInteger(versionIndex) || versionIndex < 0) {
    return fail('`versionIndex` must be a non-negative integer.', 400)
  }

  try {
    const r = await restoreHistoryVersion(user, collection, key, versionIndex, 'api')
    return ok({ restored: r.restored, durable: r.durable, value: r.value, collection, key, versionIndex })
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'Restore failed.', 404)
  }
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
