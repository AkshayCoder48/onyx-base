import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 300

/**
 * GET /api/files/{fileId} — file metadata (JSON), or the BYTES when
 *   `?download=1` (streamed from the durable Telegram storage; never loads
 *   the whole file into memory beyond the fetch itself).
 *   `?download=1&as=attachment` sets Content-Disposition: attachment.
 * HEAD /api/files/{fileId} — metadata existence check.
 * DELETE /api/files/{fileId} — permanent delete (DB + Telegram document),
 *   durability-gated.
 */
async function GET_handler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const user = cred.cred.user

  const { findFileByIdWithRehydrate, fileView } = await import('@/lib/data-store')
  const file = await findFileByIdWithRehydrate(user.dbUserId, user.userId, id)
  if (!file) return uerr('FILE_NOT_FOUND', `File "${id}" not found.`, 404)

  if (req.nextUrl.searchParams.get('download') === '1') {
    const { streamFileRecordResponse } = await import('@/lib/file-stream')
    const asAttachment = req.nextUrl.searchParams.get('as') === 'attachment'
    const streamed = await streamFileRecordResponse(file, {
      rangeHeader: req.headers.get('range'),
      asAttachment,
      inline: !asAttachment,
      cacheControl: 'no-store',
    })
    if (!streamed) return uerr('DOWNLOAD_FAILED', 'The file bytes could not be fetched from storage.', 502)
    return streamed
  }

  const origin = new URL(req.url).origin
  const view = fileView(file, origin)
  // Dual-shape: legacy dashboard `ok/file` + PRD `success/data` in one body.
  const dual = { success: true, ok: true, data: { file: view }, file: view, meta: { requestId: 'req_' + Math.random().toString(36).slice(2, 10) } }
  return new Response(JSON.stringify(dual), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } })
}

/** HEAD /api/files/{fileId} — existence + size headers (204/404). */
async function HEAD_handler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { findFileByIdWithRehydrate } = await import('@/lib/data-store')
  const file = await findFileByIdWithRehydrate(cred.cred.user.dbUserId, cred.cred.user.userId, id)
  return new Response(null, {
    status: file ? 204 : 404,
    headers: file ? { 'X-File-Name': encodeURIComponent(file.fileName), 'X-File-Size': String(file.size), 'X-File-Type': file.mimeType } : {},
  })
}

/** DELETE /api/files/{fileId} — permanent delete (DB + Telegram), durability-gated. */
async function DELETE_handler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const user = cred.cred.user
  const { deleteFileRecordWithRehydrate, awaitDurabilityGate } = await import('@/lib/data-store')
  const removed = await deleteFileRecordWithRehydrate(user.dbUserId, user.userId, id)
  if (!removed) return uerr('FILE_NOT_FOUND', `File "${id}" not found.`, 404)
  const durable = await awaitDurabilityGate(user.userId, 'file.delete').catch(() => false)
  return uok({ deleted: true, id, fileName: removed.fileName, durable })
}

export const GET = withAccount(GET_handler)
export const HEAD = withAccount(HEAD_handler)
export const DELETE = withAccount(DELETE_handler)
