import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail, getPublicOrigin } from '@/lib/auth'
import {
  listFileRecords,
  uploadFile,
  fileView,
  MAX_FILE_SIZE,
  resolveBotApiBaseUrl,
  awaitDurabilityGate,
} from '@/lib/data-store'
import { convergeAccountView } from '@/lib/kv'
import { logAction } from '@/lib/kv'
import { sendEventMessage, effectiveUploadLimitBytes } from '@/lib/telegram'

export const runtime = 'nodejs'
// Allow large multipart uploads (up to 2 GB). Next.js route handlers stream
// the request body, so this just disables any default body-size guard.
export const maxDuration = 300

/** GET /api/files — list the developer's stored files.
 *
 * Converges the account view BEFORE listing (same net as the KV list route):
 * without it, a stale instance kept serving pre-deletion file lists — the
 * "deleted it but the thing is still visible" bug. Empty lists additionally
 * block on a FRESH rehydrate so a cold instance never claims the user has
 * zero files while durable records exist on the Telegram mirror.
 * `?fresh=1` (sent automatically by the UI right after a mutation) forces
 * the real-durable-tip check.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const origin = getPublicOrigin(req)
  const forceFresh = req.nextUrl.searchParams.get('fresh') === '1'
  let files = listFileRecords(user.dbUserId)
  if (files.length === 0) {
    // Cold instance: blocking fresh rehydrate before answering "no files".
    const { maybeRehydrateAccount } = await import('@/lib/data-store')
    const rehydrated = await maybeRehydrateAccount(user.userId, { fresh: true, force: forceFresh }).catch(() => false)
    if (rehydrated) files = listFileRecords(user.dbUserId)
  } else {
    // Warm instance: converge with the durable tip (rev-compare is ~free).
    await convergeAccountView(user, { forceFresh })
    files = listFileRecords(user.dbUserId)
  }
  // The effective upload limit depends on whether the user has a local Bot API
  // server configured: 50 MB (cloud) or 2 GB (local). The UI uses this to set
  // the upload button's disabled state + the limit badge.
  const maxFileUploadBytes = effectiveUploadLimitBytes(resolveBotApiBaseUrl(user.dbUserId))
  return ok({ files: files.map((f) => fileView(f, origin)), maxFileSize: MAX_FILE_SIZE, maxFileUploadBytes })
}

/**
 * POST /api/files — upload a file (multipart/form-data with a `file` field).
 *
 * Accepts ANY file extension (exe, txt, png, jpg, zip, …). The file is streamed
 * to the user's Telegram chat via `sendDocument`, then indexed locally with the
 * returned Telegram file_id. A permanent `/f/<fileId>` link is returned that
 * proxies downloads through this server (the Telegram URL is never exposed).
 *
 * DURABILITY: the response waits for the account manifest pin (bounded 22s
 * gate) so "uploaded" means durably stored — the record cannot vanish from
 * other instances' views seconds later. `durable:false` in the response is
 * honest (retryable) and surfaced by the UI.
 *
 * Optional form fields:
 *   - label   : human-friendly note
 *   - public  : "true"|"false" — whether the link works without auth (default true)
 */
export async function POST(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  let form: FormData
  try {
    form = await req.formData()
  } catch {
    return fail('Expected multipart/form-data with a `file` field.', 400)
  }

  const file = form.get('file')
  if (!(file instanceof File)) {
    return fail('No `file` field found in the upload.', 400)
  }

  const label = (form.get('label') as string | null)?.trim() || null
  const publicFlag = form.get('public')
  const bucket = (form.get('bucket') as string | null)?.trim()?.toLowerCase() || null
  const isPublic = publicFlag === null ? true : publicFlag !== 'false'

  const fileName = file.name || 'untitled'
  const mimeType = file.type || 'application/octet-stream'

  let result: Awaited<ReturnType<typeof uploadFile>>
  try {
    // Bucket routing: a named bucket must exist; a PRIVATE bucket forces
    // the file private regardless of the isPublic flag (a public bucket never
    // makes an explicitly-private file public).
    let bucketAccess: 'public' | 'private' | null = null
    if (bucket) {
      const { getBucket } = await import('@/lib/buckets')
      const b = await getBucket(user, bucket)
      if (!b) return fail(`Bucket "${bucket}" does not exist — create it first.`, 404)
      bucketAccess = b.access
    }
    result = await uploadFile(user.dbUserId, {
      file: file as unknown as Blob,
      fileName,
      mimeType,
      size: file.size,
      label,
      isPublic: bucketAccess === 'private' ? false : isPublic,
      bucket,
    })
  } catch (err) {
    console.error('[files] upload failed:', err)
    return fail('The file upload failed while talking to storage. Please try again.', 502)
  }

  if ('error' in result) {
    // Error-code mapping — the old code answered 413 for EVERY failure
    // (including "Telegram not configured"), which the UI rendered as a
    // misleading size warning. Map honestly now.
    const msg = result.error
    const status =
      /not available|not configured|incomplete/i.test(msg) ? 503 // backend unconfigured
      : /exceeds|limit/i.test(msg) ? 413 // genuine size-limit rejection
      : /too large|too big/i.test(msg) ? 413
      : 502 // transport failure
    return fail(msg, status)
  }

  // Durability gate (fast-file semantics): the file BYTES are permanent on
  // Telegram the moment sendDocument succeeded — that is already a durable
  // write. The account core-doc pin (metadata cross-instance visibility) gets
  // a SHORT-bounded wait: a clean network confirms it in ~1-2s; under a
  // Telegram flood window we refuse to make the user wait tens of seconds
  // (the old 22s gate is what made a 90KB upload take 30s). The flush keeps
  // running server-side (keep-alive) and lands seconds later — we say so
  // honestly via `metadataPending` instead of blocking.
  const durable = await awaitDurabilityGate(user.userId, 'file.upload', { budgetMs: 4000 }).catch(() => false)

  await logAction(user, 'file.upload', undefined, `${fileName} (${file.size} bytes)`, 'dashboard')

  return ok({
    file: fileView(result.record, getPublicOrigin(req)),
    durable,
    /** Bytes are permanently stored on Telegram (sendDocument succeeded). */
    fileDurable: true,
    /** Core-doc pin still flushing in the background (true = not yet confirmed). */
    metadataPending: !durable,
    maxFileSize: MAX_FILE_SIZE,
    maxFileUploadBytes: effectiveUploadLimitBytes(resolveBotApiBaseUrl(user.dbUserId)),
  })
}
