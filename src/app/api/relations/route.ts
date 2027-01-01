import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, resolveCredential } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/relations — list every recorded relation (source → targets).
 * Per-document CRUD + resolve live in the catch-all child ([...segments]);
 * the reverse lookup lives at POST /api/relations/query.
 */

async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listKeys } = await import('@/lib/kv')
  const items = await listKeys(cred.cred.user, 'relations')
  const relations = items
    .filter((i) => i.key.startsWith('rel:'))
    .map((i) => {
      const v = (i.value ?? {}) as { targets?: Array<{ collection: string; id: string }> }
      const [from, fromId] = i.key.slice(4).split('/')
      return { from, fromId, targets: v.targets ?? [], count: (v.targets ?? []).length, updatedAt: i.updatedAt }
    })
  return uok({ relations, count: relations.length })
}

export const GET = withAccount(GET_handler)
