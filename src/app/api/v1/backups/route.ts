import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { createBackup, listBackups } from '@/lib/db-features'

export const runtime = 'nodejs'
export const maxDuration = 120

/**
 * GET /api/v1/backups — list the account's snapshot backups (newest first).
 */
async function GET_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const backups = await listBackups(user)
  return ok({ backups, total: backups.length })
}

/**
 * POST /api/v1/backups — snapshot the whole account into ONE gzipped
 * Telegram document + register it. Retention: the newest 10 are kept (older
 * documents are quietly deleted). Returns the backup entry + durable flag.
 */
async function POST_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  try {
    const { backup, durable } = await createBackup(user)
    return ok({ backup, durable })
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'Backup failed.', 500)
  }
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
