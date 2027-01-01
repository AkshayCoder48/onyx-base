import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/indexes/{collection}/{field}/lookup?value= — direct index hit
 * (the PRD "faster document lookups" fast path). `value` is the RAW field
 * value (not JSON-encoded — encoded server-side for the map key).
 */

const IDX_COLLECTION = 'indexes'
const mapKey = (collection: string, field: string, value: string) => `ix:${collection}/${field}/${encodeURIComponent(value)}`

async function GET_handler(req: NextRequest, { params }: { params: Promise<{ collection: string; field: string }> }) {
  const { collection, field } = await params
  const value = req.nextUrl.searchParams.get('value')
  if (value === null) return uerr('VALIDATION_ERROR', 'Query parameter `value` is required.', 400)
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res

  const { getKey } = await import('@/lib/kv')
  const r = await getKey(cred.cred.user, mapKey(collection, field, value), IDX_COLLECTION)
  const ids = (r?.value as { ids?: string[] } | null)?.ids ?? []
  return uok({ collection, field, value, ids, count: ids.length })
}

export const GET = withAccount(GET_handler)
