import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, ok, fail, getPublicOrigin } from '@/lib/auth'
import {
  listFileRecords,
  uploadFile,
  fileView,
  MAX_FILE_SIZE,
  awaitDurabilityGate,
} from '@/lib/data-store'
import { convergeAccountView } from '@/lib/kv'
import { logAction } from '@/lib/kv'
import { effectiveUploadLimitBytes } from '@/lib/mtproto/files'

export const runtime = 'nodejs'
export const maxDuration = 300

/**
 * GET /v1/files
 * Auth: Authorization: Bearer kv_live_xxx
 *
 * Lists all stored files. Returns the permanent `/f/<fileId>` download URL for
 * each — that link works without auth (unless the file was marked private).
 */
async function GET_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const z = authorize(user, req, { scope: 'files' })
  if (!z.ok) return authorizeFailResponse(z)

  // Converged listing (same net as the dashboard route): never serve a
  // pre-deletion list, and never answer "no files" from a cold instance.
  const forceFresh = req.nextUrl.searchParams.get('fresh') === '1'
  let files = listFileRecords(user.dbUserId)
  if (files.length === 0) {
    const { maybeRehydrateAccount } = await import('@/lib/data-store')
    const rehydrated = await maybeRehydrateAccount(user.userId, { fresh: true, force: forceFresh }).catch(() => false)
    if (rehydrated) files = listFileRecords(user.dbUserId)
  } else {
    await convergeAccountView(user, { forceFresh })
    files = listFileRecords(user.dbUserId)
  }
  const views = files.map((f) => fileView(f, getPublicOrigin(req)))
  const maxFileUploadBytes = Math.max(
    effectiveUploadLimitBytes(),
    Number.MAX_SAFE_INTEGER,
  )
  return ok({ files: views, maxFileSize: MAX_FILE_SIZE, maxFileUploadBytes })
}

/**
 * POST /v1/files
 * Auth: Authorization: Bearer kv_live_xxx
 * Body: multipart/form-data with a `file` field (any extension, auto-chunked for unlimited sizes).
 *
 * Optional form fields: `label`, `public` ("true"|"false"), `bucket`.
 */
async function POST_handler(req: NextRequest) {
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

  const z = authorize(user, req, { scope: 'files', bytesWritten: file.size })
  if (!z.ok) return authorizeFailResponse(z)

  const label = (form.get('label') as string | null)?.trim() || null
  const publicFlag = form.get('public') ?? form.get('isPublic')
  const bucket = (form.get('bucket') as string | null)?.trim()?.toLowerCase() || null
  const isPublic = publicFlag === null ? true : publicFlag !== 'false'

  const fileName = file.name || 'untitled'
  const mimeType = file.type || 'application/octet-stream'

  let result: Awaited<ReturnType<typeof uploadFile>>
  try {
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
    console.error('[v1/files] upload failed:', err)
    return fail('The file upload failed while talking to storage. Please try again.', 502)
  }

  if ('error' in result) {
    const msg = result.error
    const status =
      /not available|not configured|incomplete/i.test(msg) ? 503
      : /quota|exceeds|limit/i.test(msg) ? 413
      : 502
    return fail(msg, status)
  }

  const durable = await awaitDurabilityGate(user.userId, 'file.upload', { strict: true, budgetMs: 4000 }).catch(() => false)

  await logAction(user, 'file.upload', undefined, `${fileName} (${file.size} bytes)`, 'api')

  return ok({
    file: fileView(result.record, getPublicOrigin(req)),
    durable,
    fileDurable: true,
    metadataPending: !durable,
    maxFileSize: MAX_FILE_SIZE,
    maxFileUploadBytes: Math.max(
      effectiveUploadLimitBytes(),
      Number.MAX_SAFE_INTEGER,
    ),
  })
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
