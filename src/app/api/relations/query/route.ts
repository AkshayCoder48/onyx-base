import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/relations/query — reverse relational lookup (PRD: "Basic
 * relational queries").
 *
 * Body { collection, id } → every document (in any collection) whose
 * relation record references this target. Scan is over the `relations`
 * system collection only (bounded by the number of linked documents).
 */

const REL_COLLECTION = 'relations'

interface Target { collection: string; id: string }
const isTarget = (t: unknown): t is Target =>
  !!t && typeof t === 'object' && typeof (t as Target).collection === 'string' && typeof (t as Target).id === 'string'

async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const collection = String(body.collection ?? '').trim()
  const id = String(body.id ?? '').trim()
  if (!collection || !id) return uerr('VALIDATION_ERROR', 'Fields `collection` and `id` are required.', 400)

  const { listKeys } = await import('@/lib/kv')
  const items = await listKeys(cred.cred.user, REL_COLLECTION)
  const referencing: Array<{ fromCollection: string; fromId: string }> = []
  for (const i of items) {
    if (!i.key.startsWith('rel:')) continue
    const value = (i.value ?? {}) as { targets?: unknown[] }
    if (!Array.isArray(value.targets)) continue
    if (value.targets.some((t) => isTarget(t) && t.collection === collection && t.id === id)) {
      const [fromCol, fromId] = i.key.slice(4).split('/')
      if (fromCol && fromId) referencing.push({ fromCollection: fromCol, fromId })
    }
  }
  return uok({ target: { collection, id }, referencedBy: referencing, count: referencing.length })
}

export const POST = withAccount(POST_handler)
