import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody, MAX_BATCH_OPS, valueTooLarge, MAX_VALUE_BYTES } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/batch — the PRD §5.2 batch engine.
 *   Body: { operations: [ { type: 'set'|'del', collection?, key, value?, ttlMinutes?, tags? }, … ] }
 *   All operations validated; each op returns an individual result; the
 *   batch is applied in one pass (per-op errors never stop the rest).
 *   `atomic: true` → validate first, apply only if every op is valid.
 */
async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const ops = Array.isArray(body.operations) ? body.operations : []
  if (ops.length === 0) return uerr('VALIDATION_ERROR', 'Field `operations` (array) is required.', 400)
  if (ops.length > MAX_BATCH_OPS) return uerr('PAYLOAD_TOO_LARGE', `Too many operations (max ${MAX_BATCH_OPS}).`, 413)
  const atomic = body.atomic === true

  // Validate ALL operations first (PRD: validate all; atomic mode never
  // applies a partially-valid batch).
  const normalized: Array<{ op: 'set' | 'del'; collection: string; key: string; value?: unknown; ttlMinutes?: number | null; tags?: string[] | null }> = []
  const validationErrors: Array<{ index: number; error: string }> = []
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i] as Record<string, unknown>
    const type = String(o.type ?? o.op ?? '')
    const key = String(o.key ?? '').trim()
    const collection = String(o.collection ?? 'default')
    if (!key) { validationErrors.push({ index: i, error: 'key required' }); continue }
    if (type === 'set' || type === 'del') {
      if (type === 'set' && o.value === undefined) { validationErrors.push({ index: i, error: 'value required for set' }); continue }
      if (type === 'set' && valueTooLarge(o.value)) { validationErrors.push({ index: i, error: `value exceeds ${MAX_VALUE_BYTES} bytes` }); continue }
      normalized.push({ op: type, collection, key, value: o.value, ttlMinutes: o.ttlMinutes !== undefined ? Number(o.ttlMinutes) : null, tags: Array.isArray(o.tags) ? (o.tags as string[]) : null })
    } else {
      validationErrors.push({ index: i, error: `unknown type "${type}" (use set|del)` })
    }
  }
  if (atomic && validationErrors.length > 0) {
    return uerr('VALIDATION_ERROR', `Atomic batch rejected: ${validationErrors.length} invalid operation(s); nothing was applied.`, 400)
  }

  const { bulkOps } = await import('@/lib/db-features')
  const r = await bulkOps(cred.cred.user, normalized as never, 'unified-batch')
  return uok({
    applied: r.applied,
    requested: ops.length,
    errors: [...validationErrors.map((v) => ({ index: v.index, error: v.error })), ...r.errors.map((e) => ({ key: e.key, error: e.error }))],
    durable: r.durable,
    atomic,
  }, 201)
}

export const POST = withAccount(POST_handler)
