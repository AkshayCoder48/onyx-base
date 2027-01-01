import { NextRequest } from 'next/server'
import { withAccount } from '@/lib/account'
import { authenticateAdmin, fail, ok } from '@/lib/auth'
import { getUser, saveUser } from '@/lib/registry'

export const runtime = 'nodejs'

/** PATCH { suspended: boolean } */
export const PATCH = withAccount(async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  const admin = await authenticateAdmin(req.headers.get('authorization'))
  if (!admin) return fail('Administrator access required.', 403)
  const { id } = await params
  const body = await req.json().catch(() => null)
  if (typeof body?.suspended !== 'boolean') return fail('Body must be { "suspended": boolean }.')
  if (`usr_${id}` === admin.userId) return fail('You cannot suspend yourself.')
  const user = await getUser(id)
  if (!user) return fail('User not found.', 404)
  await saveUser({ ...user, suspended: body.suspended })
  return ok({ user: { ...user, suspended: body.suspended } })
})
