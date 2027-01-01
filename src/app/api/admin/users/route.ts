import { NextRequest } from 'next/server'
import { withAccount } from '@/lib/account'
import { authenticateAdmin, fail, ok } from '@/lib/auth'
import { listUsers, registryIsPersistent } from '@/lib/registry'

export const runtime = 'nodejs'

/** Identity metadata only. Administrators never see another user's data. */
export const GET = withAccount(async (req: NextRequest) => {
  if (!(await authenticateAdmin(req.headers.get('authorization')))) return fail('Administrator access required.', 403)
  const users = await listUsers()
  return ok({ users, stats: { users: users.length, suspended: users.filter((u) => u.suspended).length }, persistent: registryIsPersistent() })
})
