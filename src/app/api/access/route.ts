import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, resolveCredential } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/access — every collection's access rule (PRD §4 Access Rules).
 * Per-collection PUT/DELETE live at /api/access/{collection}.
 */

async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listKeys } = await import('@/lib/kv')
  const { listCollections } = await import('@/lib/data-store')
  // System collections (__*) are engine namespaces — never listed as
  // user-facing access rules (they stay private permanently).
  const cols = (listCollections(cred.cred.user.dbUserId) as Array<{ name: string; records?: number }>).filter((c) => !c.name.startsWith('__'))
  const rules = await listKeys(cred.cred.user, '__access__').catch(() => [])
  const map = new Map<string, string>()
  for (const r of rules) {
    if (!r.key.startsWith('acc:')) continue
    const v = (r.value as { access?: string }) ?? {}
    map.set(r.key.slice(4), v.access === 'public' ? 'public' : 'private')
  }
  return uok({
    rules: cols.map((c) => ({ collection: c.name, access: map.get(c.name) ?? 'private', records: c.records ?? 0 })),
    publicCount: Array.from(map.values()).filter((v) => v === 'public').length,
    note: 'Unlisted collections default to private. Read-only keys + per-key policies: /api/apikeys; resource-scoped tokens: /api/tokens.',
  })
}

export const GET = withAccount(GET_handler)
