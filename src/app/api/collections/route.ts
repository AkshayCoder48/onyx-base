import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Collections (PRD §4.2) ──────────────────────────────────────────────
 *
 * GET /api/collections — list with record counts (system collections
 * flagged). POST creates one { name } — it appears in the dashboard
 * immediately even before any record is written.
 */
async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listCollections } = await import('@/lib/data-store')
  const { SYSTEM_COLLECTIONS } = await import('@/lib/db-features')
  const cols = listCollections(cred.cred.user.dbUserId)
  return uok({
    collections: cols.map((c) => ({ ...c, isSystem: SYSTEM_COLLECTIONS.has(c.name) })),
    count: cols.length,
    totalRecords: cols.reduce((n, c) => n + c.records, 0),
  })
}

/** POST /api/collections — create { name } (idempotent, validated). */
async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const name = String(body.name ?? '').trim()
  if (!name) return uerr('VALIDATION_ERROR', 'Field `name` is required.', 400)
  const { createCollectionName } = await import('@/lib/data-store')
  const r = createCollectionName(cred.cred.user.dbUserId, name)
  if ('error' in (r as { error?: string })) return uerr('VALIDATION_ERROR', String((r as { error?: string }).error), 400)
  const created = r.ok && !r.existed
  const existed = r.ok ? r.existed : false
  return uok({ name, created, existed, records: 0, note: 'Visible in the dashboard immediately — write a key with POST /api/keys {"collection":"' + name + '"}.' }, 201)
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
