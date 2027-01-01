import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Buckets API (PRD §1: "Buckets — separate file-storage spaces") ─────────
 *
 * The bucket engine (src/lib/buckets.ts) powers the v1 surface + the files
 * routes; this is the flat PRD surface with the unified envelope:
 *
 * GET    /api/buckets                 — list buckets + file counts.
 * POST   /api/buckets                 — create { name, access? } (default 'public').
 * GET    /api/buckets/{name}         — one bucket + its files + effective access rule.
 * PATCH  /api/buckets/{name}         — update { access } (public/private).
 * DELETE /api/buckets/{name}          — delete the bucket (files keep existing —
 *                                       they fall back to their own isPublic flag).
 *
 * Effective rule (from the engine): a PRIVATE bucket makes its files
 * private regardless of their isPublic flag; public buckets defer to each
 * file's own flag.
 */

async function GET_handler(req: NextRequest, { params }: { params: Promise<{ name?: string }> }) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { name } = await params
  const buckets = await import('@/lib/buckets')
  const { listFileRecords } = await import('@/lib/data-store')

  if (name) {
    const bucket = await buckets.getBucket(cred.cred.user, name)
    if (!bucket) return uerr('BUCKET_NOT_FOUND', `Bucket "${name}" not found.`, 404)
    const files = listFileRecords(cred.cred.user.dbUserId).filter((f) => (f.bucket ?? null) === bucket.name)
    return uok({
      bucket,
      files: files.map((f) => ({ fileId: f.fileId, fileName: f.fileName, size: f.size, isPublic: f.isPublic, downloads: f.downloads })),
      count: files.length,
      totalBytes: files.reduce((a, f) => a + f.size, 0),
      rule: 'A private bucket forces its files private; public buckets defer to each file\u2019s own isPublic flag.',
    })
  }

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

async function PATCH_handler(req: NextRequest, { params }: { params: Promise<{ name?: string }> }) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const { name } = await params
  if (!name) return uerr('VALIDATION_ERROR', 'Bucket name required.', 400)
  const body = await jsonBody(req)
  if (body.access !== 'public' && body.access !== 'private') {
    return uerr('VALIDATION_ERROR', 'Field `access` must be "public" or "private".', 400)
  }
  const buckets = await import('@/lib/buckets')
  const r = await buckets.updateBucketAccess(cred.cred.user, name, body.access)
  if (!r.ok) return uerr('BUCKET_NOT_FOUND', r.error, 404)
  const bucket = await buckets.getBucket(cred.cred.user, name)
  return uok({ bucket, updated: true, durable: r.durable })
}

async function DELETE_handler(req: NextRequest, { params }: { params: Promise<{ name?: string }> }) {
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const { name } = await params
  if (!name) return uerr('VALIDATION_ERROR', 'Bucket name required.', 400)
  const buckets = await import('@/lib/buckets')
  const r = await buckets.deleteBucket(cred.cred.user, name)
  if (!r.ok) return uerr('BUCKET_NOT_FOUND', r.error, 404)
  return uok({ deleted: true, name, note: 'Files keep existing — they fall back to their own isPublic flag.', durable: r.durable })
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
export const PATCH = withAccount(PATCH_handler)
export const DELETE = withAccount(DELETE_handler)
