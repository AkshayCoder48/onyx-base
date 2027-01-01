import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 300

/**
 * GET /api/files — list stored files (metadata + download URLs).
 *
 * DUAL-SHAPE response: the PRD envelope `{ success, data, meta }` PLUS the
 * legacy dashboard fields (`ok`, `files`, `maxFileSize`, `maxFileUploadBytes`)
 * at the top level — the dashboard's `api()` reader and PRD clients both
 * read the SAME response. No second route, no duplicated logic.
 */
async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const user = cred.cred.user

  const { listFileRecords, fileView } = await import('@/lib/data-store')
  const { effectiveUploadLimitBytes } = await import('@/lib/mtproto/files')
  const { convergeAccountView } = await import('@/lib/kv')
  const origin = new URL(req.url).origin
  const forceFresh = req.nextUrl.searchParams.get('fresh') === '1'

  let files = listFileRecords(user.dbUserId)
  if (files.length === 0) {
    // Cold instance: blocking fresh rehydrate before answering "no files".
    const { maybeRehydrateAccount } = await import('@/lib/data-store')
    const rehydrated = await maybeRehydrateAccount(user.userId, { fresh: true, force: forceFresh }).catch(() => false)
    if (rehydrated) files = listFileRecords(user.dbUserId)
  } else {
    await convergeAccountView(user, { forceFresh }).catch(() => undefined)
    files = listFileRecords(user.dbUserId)
  }

  const bucket = req.nextUrl.searchParams.get('bucket')
  const filtered = bucket ? files.filter((f) => (f.bucket ?? null) === bucket) : files
  const maxFileUploadBytes = Math.max(
    effectiveUploadLimitBytes(),
    Number.MAX_SAFE_INTEGER,
  )
  const MAX_FILE_SIZE = Number.MAX_SAFE_INTEGER

  const body = uok({
    files: filtered.map((f) => fileView(f, origin)),
    count: filtered.length,
    totalBytes: filtered.reduce((n, f) => n + f.size, 0),
    maxFileUploadBytes,
    note: 'Download via GET /api/files/{fileId}?download=1 (streams from storage).',
  })
  // Merge the legacy dashboard fields into the same JSON (both readers win).
  const payload = JSON.parse(await body.text()) as { success: boolean; data: Record<string, unknown>; meta: Record<string, unknown> }
  return new Response(JSON.stringify({
    ...payload,
    ok: true,
    files: payload.data.files,
    maxFileSize: MAX_FILE_SIZE,
    maxFileUploadBytes,
  }), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } })
}

/**
 * POST /api/files — upload (multipart/form-data: `file`, optional `label`,
 * `bucket`, `public`). Streams to the durable Telegram mirror; response
 * carries the file id + download link. Auth: API keys AND share tokens
 * (write). Dual-shape: legacy `ok:true` + PRD `success:true`.
 */
async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const user = cred.cred.user

  let form: FormData
  try {
    form = await req.formData()
  } catch {
    return uerr('VALIDATION_ERROR', 'Expected multipart/form-data with a `file` field.', 400)
  }
  const file = form.get('file')
  if (!(file instanceof File)) return uerr('VALIDATION_ERROR', 'No `file` field found in the upload.', 400)
  const label = (form.get('label') as string | null)?.trim() || null
  const bucket = (form.get('bucket') as string | null)?.trim()?.toLowerCase() || null
  const publicFlag = form.get('public') ?? form.get('isPublic')
  const isPublic = publicFlag === null ? true : publicFlag !== 'false'

  const { uploadFile } = await import('@/lib/data-store')
  const { awaitDurabilityGate } = await import('@/lib/data-store')
  try {
    let bucketAccess: 'public' | 'private' | null = null
    if (bucket) {
      const { getBucket } = await import('@/lib/buckets')
      const b = await getBucket(user, bucket)
      if (!b) return uerr('BUCKET_NOT_FOUND', `Bucket "${bucket}" does not exist — create it first.`, 404)
      bucketAccess = b.access
    }
    const result = await uploadFile(user.dbUserId, {
      file: file as unknown as Blob,
      fileName: file.name || 'untitled',
      mimeType: file.type || 'application/octet-stream',
      size: file.size,
      label,
      isPublic: bucketAccess === 'private' ? false : isPublic,
      bucket,
    })
    if ('error' in result) {
      const msg = result.error
      const status = /not available|not configured|incomplete/i.test(msg) ? 503 : /quota|exceeds|too large|too big/i.test(msg) ? 413 : 502
      return uerr('UPLOAD_FAILED', msg, status as 413 | 502 | 503)
    }
    const durable = await awaitDurabilityGate(user.userId, 'file.upload', { strict: true, budgetMs: 4000 }).catch(() => false)
    const origin = new URL(req.url).origin
    const f = result.record
    const view = { id: f.fileId, fileId: f.fileId, fileName: f.fileName, mimeType: f.mimeType, size: f.size, storageMode: f.storageMode ?? 'server', bucket: f.bucket ?? null, label: f.label, isPublic: f.isPublic, downloads: f.downloads, createdAt: f.createdAt, url: `${origin}/f/${f.fileId}`, parts: f.parts?.length ?? 1 }
    return new Response(JSON.stringify({ success: true, ok: true, data: { file: view, durable }, file: view, meta: { requestId: 'req_' + Math.random().toString(36).slice(2, 10) } }), { status: 201, headers: { 'Content-Type': 'application/json; charset=utf-8' } })
  } catch (err) {
    console.error('[unified files] upload failed:', err)
    return uerr('UPLOAD_FAILED', 'The file upload failed while talking to storage. Please try again.', 502)
  }
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
