import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Buckets API root (PRD §1) ──────────────────────────────────────────────
 *
 * GET  /api/buckets — list buckets + file counts.
 * POST /api/buckets — create { name, access? } (default 'public').
 * Per-bucket GET/PATCH/DELETE live at /api/buckets/{name}.
 */

async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const buckets = await import('@/lib/buckets')
  const { listFileRecords } = await import('@/lib/data-store')
  const list = await buckets.listBuckets(cred.cred.user)
  const allFiles = listFileRecords(cred.cred.user.dbUserId)
  const byBucket = new Map<string, { files: number; bytes: number }>()
  for (const f of allFiles) {
    const k = f.bucket ?? '(none)'
    const e = byBucket.get(k) ?? { files: 0, bytes: 0 }
    e.files++; e.bytes += f.size
    byBucket.set(k, e)
  }
  return uok({
    buckets: list.map((b) => ({ ...b, files: byBucket.get(b.name)?.files ?? 0, totalBytes: byBucket.get(b.name)?.bytes ?? 0 })),
    unbucketed: byBucket.get('(none)') ?? { files: 0, bytes: 0 },
    count: list.length,
  })
}

async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const buckets = await import('@/lib/buckets')
  const access = body.access === 'private' ? 'private' : 'public'
  const r = await buckets.createBucket(cred.cred.user, String(body.name ?? ''), access)
  if (!r.ok) return uerr('VALIDATION_ERROR', r.error, 400)
  return uok({ bucket: r.bucket, existed: r.existed, durable: r.durable }, 201)
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
