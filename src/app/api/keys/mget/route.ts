import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody, MAX_BATCH_OPS, valueTooLarge, MAX_VALUE_BYTES } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/keys/mget — bulk retrieve.
 *   Body: { keys: ['a','b',…], collection? } — up to 100 keys.
 *   Returns one item per key: found items carry value+type+updatedAt,
 *   missing ones carry found:false.
 */
async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const keys = Array.isArray(body.keys) ? body.keys.map(String) : []
  if (keys.length === 0) return uerr('VALIDATION_ERROR', 'Field `keys` (array) is required.', 400)
  if (keys.length > MAX_BATCH_OPS) return uerr('PAYLOAD_TOO_LARGE', `Too many keys (max ${MAX_BATCH_OPS}).`, 413)
  const { targetCollection } = await import('@/lib/unified-api')
  const { collection, err } = targetCollection(cred.cred, body.collection as string | undefined ?? (body.space as string | undefined))
  if (err) return err
  const { mgetKeys } = await import('@/lib/kv')
  const items = await mgetKeys(cred.cred.user, keys, collection)
  const found = items.filter((i) => i.found).length
  return uok({ items, found, missing: items.length - found, collection })
}

export const POST = withAccount(POST_handler)
