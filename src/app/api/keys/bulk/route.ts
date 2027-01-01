import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody, MAX_BATCH_OPS, valueTooLarge, MAX_VALUE_BYTES } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/keys/bulk — bulk set (up to 100 entries in one call).
 *   Body: { entries: [{ key, value, collection?, ttlMinutes?, tags? }, …] }
 *   Every entry validated; per-entry results returned. Durable = mirrored
 *   to Telegram before responding.
 */
async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const entries = Array.isArray(body.entries) ? body.entries : []
  if (entries.length === 0) return uerr('VALIDATION_ERROR', 'Field `entries` (array) is required.', 400)
  if (entries.length > MAX_BATCH_OPS) return uerr('PAYLOAD_TOO_LARGE', `Too many entries (max ${MAX_BATCH_OPS}).`, 413)
  for (const e of entries) {
    if (valueTooLarge((e as { value?: unknown }).value)) {
      return uerr('PAYLOAD_TOO_LARGE', `An entry's value exceeds the ${MAX_VALUE_BYTES}-byte limit.`, 413)
    }
  }
  const { setKeysBulk } = await import('@/lib/kv')
  const r = await setKeysBulk(cred.cred.user, entries as never, 'unified-api')
  const okCount = r.results.filter((x) => x.ok).length
  return uok({ results: r.results, applied: okCount, failed: r.results.length - okCount, durable: r.durable }, 201)
}

export const POST = withAccount(POST_handler)
