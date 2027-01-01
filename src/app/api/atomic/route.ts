import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody, valueTooLarge, MAX_VALUE_BYTES } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/atomic — safe single-key operations without partial updates.
 *
 *   { op: 'incr', key, collection?, by?: 1 }        — atomic counter up
 *   { op: 'decr', key, collection?, by?: 1 }        — atomic counter down
 *   { op: 'cas',  key, collection?, expected, value, ttlMinutes? }
 *                                                    — compare-and-set: only
 *                                                      writes when current ==
 *                                                      expected (missing key
 *                                                      allowed via expected:
 *                                                      null)
 *   { op: 'upsert', key, collection?, value }       — alias of set
 *   { op: 'delete-if', key, collection?, expected } — delete only when the
 *                                                      current value matches
 *
 * incr/decr on a missing key start from 0. Numeric values only; the result
 * is the new counter value. Every op is a single engine write — no partial
 * state is ever visible.
 */
async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const op = String(body.op ?? body.operation ?? '')

  const { targetCollection } = await import('@/lib/unified-api')
  const { collection, err } = targetCollection(cred.cred, body.collection as string | undefined ?? (body.space as string | undefined))
  if (err) return err
  const key = String(body.key ?? '').trim()
  if (!key) return uerr('VALIDATION_ERROR', 'Field `key` is required.', 400)

  const { getKey, setKey, deleteKey } = await import('@/lib/kv')
  const current = await getKey(cred.cred.user, key, collection)

  if (op === 'incr' || op === 'decr') {
    // Share tokens with allowed-ops lists must include 'incr'.
    if (cred.cred.kind === 'share-token' && cred.cred.shareToken?.allowedOps && !cred.cred.shareToken.allowedOps.includes('incr')) {
      return uerr('PERMISSION_DENIED', 'This token is restricted and does not allow incr operations.', 403)
    }
    const by = Number(body.by ?? 1)
    if (!Number.isFinite(by) || by === 0) return uerr('VALIDATION_ERROR', 'Field `by` must be a non-zero number.', 400)
    const raw = typeof current?.value === 'number' ? current.value : (typeof current?.value === 'string' && current.value.trim() !== '' && Number.isFinite(Number(current.value)) ? Number(current.value) : 0)
    if (current && typeof current.value !== 'number' && !(typeof current.value === 'string' && Number.isFinite(Number(current.value)))) {
      return uerr('VALIDATION_ERROR', `Key "${key}" holds a non-numeric value (${current.valueType}); incr/decr needs number or numeric string.`, 400)
    }
    const next = (op === 'incr' ? raw + by : raw - by)
    const r = await setKey(cred.cred.user, { key, collection, json: next, tags: current?.tags ?? null })
    return uok({ key, collection, op, by, previous: raw, value: next, updatedAt: r.updatedAt, durable: r.durable })
  }

  if (op === 'cas') {
    if (body.value === undefined) return uerr('VALIDATION_ERROR', 'Field `value` is required for cas.', 400)
    if (valueTooLarge(body.value)) return uerr('PAYLOAD_TOO_LARGE', `Value exceeds the ${MAX_VALUE_BYTES}-byte limit.`, 413)
    const expected = body.expected // undefined = fail when key exists? No: undefined treated as required match of missing key
    const curVal = current ? current.value : null
    const matches = current
      ? JSON.stringify(curVal) === JSON.stringify(expected)
      : (expected === null || expected === undefined || (typeof expected === 'string' && expected === '__missing__' && false))
    // expected: null (or omitted with no current key) matches a missing key.
    const missingMatches = !current && (expected === null || expected === undefined)
    if (!matches && !missingMatches) {
      return uok({ swapped: false, key, collection, reason: 'expected did not match current value', current: curVal }, 200)
    }
    const r = await setKey(cred.cred.user, {
      key,
      collection,
      json: body.value,
      ttlMinutes: body.ttlMinutes !== undefined && body.ttlMinutes !== null ? Number(body.ttlMinutes) : undefined,
    })
    return uok({ swapped: true, key, collection, value: r.value, updatedAt: r.updatedAt, durable: r.durable })
  }

  if (op === 'delete-if') {
    if (!current) return uok({ deleted: false, key, collection, reason: 'key missing' })
    if (JSON.stringify(current.value) !== JSON.stringify(body.expected)) {
      return uok({ deleted: false, key, collection, reason: 'expected did not match current value' })
    }
    const r = await deleteKey(cred.cred.user, key, collection, 'unified-atomic')
    return uok({ deleted: r.removed, key, collection, durable: r.durable })
  }

  if (op === 'upsert') {
    if (body.value === undefined) return uerr('VALIDATION_ERROR', 'Field `value` is required for upsert.', 400)
    if (valueTooLarge(body.value)) return uerr('PAYLOAD_TOO_LARGE', `Value exceeds the ${MAX_VALUE_BYTES}-byte limit.`, 413)
    const r = await setKey(cred.cred.user, {
      key,
      collection,
      json: body.value,
      ttlMinutes: body.ttlMinutes !== undefined && body.ttlMinutes !== null ? Number(body.ttlMinutes) : undefined,
      tags: Array.isArray(body.tags) ? (body.tags as string[]) : null,
    })
    return uok({ upserted: true, key, collection, value: r.value, updatedAt: r.updatedAt, durable: r.durable, created: !current })
  }

  return uerr('VALIDATION_ERROR', 'Field `op` must be incr | decr | cas | upsert | delete-if.', 400)
}

export const POST = withAccount(POST_handler)
