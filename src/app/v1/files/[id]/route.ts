import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, ok, fail, getPublicOrigin } from '@/lib/auth'
import {
  findFileByIdWithRehydrate,
  deleteFileRecordWithRehydrate,
  awaitDurabilityGate,
  fileView,
} from '@/lib/data-store'
import { logAction } from '@/lib/kv'

export const runtime = 'nodejs'
export const maxDuration = 60

/** GET /v1/files/[id] — fetch one file's metadata (owner only).
 *
 * Converged: a local miss pulls the FRESH account manifest before a 404, so
 * recently-uploaded files resolve from every serverless instance.
 */
async function GET_handler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const z = authorize(user, req, { scope: 'files' })
  if (!z.ok) return authorizeFailResponse(z)

  const { id } = await params
  const file = await findFileByIdWithRehydrate(user.dbUserId, user.userId, id)
  if (!file) return fail('File not found.', 404)

  return ok({ file: fileView(file, getPublicOrigin(req)) })
}

/** DELETE /v1/files/[id] — permanently delete a file (DB + Telegram message).
 *
 * Converged + durable: rehydrate-on-miss before 404ing, and the account
 * manifest pin lands before success is reported.
 */
async function DELETE_handler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const z = authorize(user, req, { scope: 'files' })
  if (!z.ok) return authorizeFailResponse(z)

  const { id } = await params
  const removed = await deleteFileRecordWithRehydrate(user.dbUserId, user.userId, id)
  if (!removed) return fail('File not found.', 404)

  const durable = await awaitDurabilityGate(user.userId, 'file.delete').catch(() => false)
  await logAction(user, 'file.delete', undefined, removed.fileName, 'api')
  return ok({ deleted: true, id, durable })
}

export const GET = withAccount(GET_handler)
export const DELETE = withAccount(DELETE_handler)
