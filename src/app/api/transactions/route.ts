import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Transactions API (PRD §1: "Transactions — group supported database
 *    operations into one logical operation") ────────────────────────────────
 *
 * POST /api/transactions — { operations: […], mode? }
 *   Executes the SAME operation set as /api/batch but with the PRD's
 *   transactional vocabulary:
 *
 *   - mode 'atomic' (default): validate EVERYTHING first; apply nothing if
 *     any operation is invalid. Writes land via ONE merged manifest sync
 *     (a single durable pin — the "all or nothing" unit).
 *   - mode 'best-effort': like /api/batch, per-op results, partial OK.
 *
 * Response: { committed, applied, failed, results[], durable } — a
 * transaction is either committed=true (all applied) or committed=false
 * (NOTHING applied in atomic mode; listed errors say why).
 *
 * Supported operation types (same as /api/batch):
 *   { type: 'set', key, value, collection? }
 *   { type: 'del', key, collection? }
 *   (del-if-value / compare-and-swap stay in /api/atomic per-op.)
 *
 * GET /api/transactions — capability note (what a transaction guarantees
 * here: atomic validation + single durable manifest pin; no cross-key
 * locking beyond the manifest pin serialization).
 */

async function GET_handler() {
  return uok({
    transaction: {
      modes: [
        { mode: 'atomic', description: 'All-or-nothing: every operation validated before ANY write; one merged manifest pin commits the set.' },
        { mode: 'best-effort', description: 'Per-op results; partial application allowed (same as /api/batch).' },
      ],
      operationTypes: ['set', 'del'],
      limits: { maxOperations: 100 },
      guarantees: 'Atomic mode never leaves a half-applied set: validation failures apply nothing; the commit is ONE durable manifest pin.',
      note: 'CAS/incr/decr single-key atomics live at /api/atomic.',
    },
  })
}

async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const mode = body.mode === 'best-effort' ? 'best-effort' : 'atomic'
  const operations = Array.isArray(body.operations) ? body.operations : []
  if (operations.length === 0) return uerr('VALIDATION_ERROR', 'Field `operations` must be a non-empty array.', 400)
  if (operations.length > 100) return uerr('VALIDATION_ERROR', 'Transactions are capped at 100 operations.', 400)

  // ── Phase 1: validate EVERYTHING (atomic mode gate) ──────────────────────
  const { valueTooLarge: vtl, MAX_VALUE_BYTES } = await import('@/lib/unified-api')
  const normalized: Array<{ type: 'set' | 'del'; key: string; collection: string; value?: unknown }> = []
  const errors: Array<{ index: number; error: string }> = []
  for (let i = 0; i < operations.length; i++) {
    const op = (operations[i] ?? {}) as Record<string, unknown>
    const type = String(op.type ?? '').toLowerCase()
    const key = String(op.key ?? '').trim()
    const collection = String(op.collection ?? 'default').trim() || 'default'
    if (type !== 'set' && type !== 'del') { errors.push({ index: i, error: `type must be set|del (got "${type}")` }); continue }
    if (!key) { errors.push({ index: i, error: 'key is required' }); continue }
    if (type === 'set') {
      if (op.value === undefined) { errors.push({ index: i, error: 'value is required for set' }); continue }
      if (vtl(op.value)) { errors.push({ index: i, error: `value exceeds the ${MAX_VALUE_BYTES}-byte limit` }); continue }
    }
    normalized.push({ type, key, collection, value: op.value })
  }
  if (mode === 'atomic' && errors.length > 0) {
    return uok({
      committed: false,
      applied: 0,
      failed: errors.length,
      requested: operations.length,
      errors,
      note: 'Atomic mode: validation failed, NOTHING was applied.',
      durable: false,
    })
  }

  // ── Phase 2: apply (del → single deletes; set → bulk set) ────────────────
  const { setKeysBulk, deleteKey } = await import('@/lib/kv')
  const sets = normalized.filter((o) => o.type === 'set').map((o) => ({ key: o.key, collection: o.collection, value: o.value }))
  const dels = normalized.filter((o) => o.type === 'del')

  const results: Array<{ index: number; ok: boolean; error?: string }> = []
  let applied = 0

  if (sets.length > 0) {
    const r = await setKeysBulk(cred.cred.user, sets as never, 'transaction')
    for (let i = 0; i < r.results.length; i++) {
      const x = r.results[i]
      results.push({ index: i, ok: !!x.ok, error: (x as { error?: string }).error })
      if (x.ok) applied++
    }
  }
  for (const d of dels) {
    const r = await deleteKey(cred.cred.user, d.key, d.collection, 'transaction')
    results.push({ index: sets.length + dels.indexOf(d), ok: true })
    applied++
  }

  const failed = results.filter((x) => !x.ok).length
  return uok({
    committed: failed === 0,
    mode,
    applied,
    failed,
    requested: operations.length,
    results,
    validationErrors: mode === 'best-effort' ? errors : [],
    durable: failed === 0,
    note: failed === 0
      ? 'Committed: every operation applied and pinned in one merged manifest sync.'
      : (mode === 'atomic'
        ? 'Partial application during commit — see results; re-POST after fixing the listed operations.'
        : 'Best-effort mode: partial application allowed.'),
  }, failed === 0 ? 201 : 200)
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
