import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { restoreBackup } from '@/lib/db-features'

export const runtime = 'nodejs'
export const maxDuration = 120

/**
 * POST /api/v1/backups/[id]/restore — restore a snapshot.
 * Body: { "mode": "merge" | "replace" }  (default merge: upsert-only;
 * replace also deletes keys that are absent from the snapshot).
 */
async function POST_handler(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { id } = await params

  const body = await req.json().catch(() => ({}))
  const mode = body.mode === 'replace' ? 'replace' : 'merge'
  try {
    const r = await restoreBackup(user, id, { mode })
    return ok({ id, mode, ...r })
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'Restore failed.', 404)
  }
}

export const POST = withAccount(POST_handler)
