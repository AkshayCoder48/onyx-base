import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail, getPublicOrigin } from '@/lib/auth'
import {
  findFileByIdWithRehydrate,
  deleteFileRecordWithRehydrate,
  awaitDurabilityGate,
  fileView,
} from '@/lib/data-store'
import { logAction } from '@/lib/kv'

export const runtime = 'nodejs'
// The miss-path rehydrate (Telegram manifest pull) + the durability gate are
// bounded ~22s; keep the function alive for them.
export const maxDuration = 60

/** GET /api/files/[id] — fetch one file's metadata (owner only).
 *
 * Converged: on a local miss the instance pulls the FRESH account manifest
 * before answering 404 — a file uploaded seconds ago on another serverless
 * instance must never read as "File not found" here.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const { id } = await params
  const file = await findFileByIdWithRehydrate(user.dbUserId, user.userId, id)
  if (!file) return fail('File not found.', 404)

  return ok({ file: fileView(file, getPublicOrigin(req)) })
}

/** DELETE /api/files/[id] — permanently delete a file (DB + Telegram message).
 *
 * Converged + durable: the local-miss path rehydrates first (deleting a file
 * that exists durably must never 404), and the response waits for the account
 * manifest pin so other instances' lists stop showing the file — the deleted
 * record is gone from the DATABASE before we report success.
 */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const { id } = await params
  const removed = await deleteFileRecordWithRehydrate(user.dbUserId, user.userId, id)
  if (!removed) return fail('File not found.', 404)

  // Durability gate: the deletion is pinned to the manifest before we answer.
  const durable = await awaitDurabilityGate(user.userId, 'file.delete').catch(() => false)

  await logAction(user, 'file.delete', undefined, removed.fileName, 'dashboard')
  return ok({ deleted: true, id, durable })
}
