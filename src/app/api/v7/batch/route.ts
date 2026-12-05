import { withApiHandler } from '@/lib/with-api-handler'
import { authorize, coerceValue, type ApiKeyScope } from '@/lib/auth'
import { readJson } from '@/lib/v7'
import { getKeyWithRehydrate, setKeysBulk, deleteKey, listKeysWithRehydrate } from '@/lib/kv'
import { perfLatency, perfStart } from '@/lib/perf'

export const runtime = 'nodejs'

/**
 * POST /api/v7/batch — execute several KV operations in ONE round trip.
 *
 * Body: { ops: Array<Op> } where Op is one of:
 *   { op: 'get',    key, collection? }
 *   { op: 'set',    key, value, collection? }   // value = raw or typed JSON
 *   { op: 'delete', key, collection? }
 *   { op: 'list',   collection? }
 *
 * Response: { ok: true, data: { results: Array<per-op result> } } where each
 * result is `{ ok: true, …payload }` or `{ ok: false, error, code? }`.
 * One op failing never aborts the batch — every op is answered
 * individually so callers can act on partial success.
 *
 * Per-op authorization mirrors the v1 surface: get/list need `read`,
 * set needs `write`, delete needs `delete` (plus collection allow-lists and
 * byte quotas). This is a low-invocation transport for grouped ops: a
 * multi-step plan costs ONE function invocation instead of N.
 *
 * PERF (overhaul): all `set` ops in one batch are applied with ONE merged
 * durability sync (setKeysBulk: N upserts → one sync doc upload → one pin →
 * one verify) instead of N sequential per-key syncs — the Telegram call cost
 * of a write burst collapses from O(N) to O(1), and the index pin is
 * contended once instead of N times.
 */
export const POST = withApiHandler({
  operation: 'v6.batch',
  requireAuth: true,
  handler: async (req, ctx) => {
    if (!ctx.user) return ctx.fail('Unauthorized.', 401)
    const user = ctx.user

    const body = await readJson(req)
    const ops = body?.ops
    if (!Array.isArray(ops) || ops.length === 0) {
      return ctx.fail('`ops` must be a non-empty array.', 400)
    }
    if (ops.length > 25) {
      return ctx.fail('Too many ops (max 25 per batch).', 400)
    }

    const p = perfStart()
    const results: Array<Record<string, unknown>> = []
    /** Indices into `results` that belong to deferred set-ops (executed as
     * one merged bulk write at the end of the pass). */
    const pendingSetIdx: number[] = []
    const pendingSetEntries: Array<{ key: string; value: unknown; collection: string }> = []

    for (let i = 0; i < ops.length; i++) {
      const op = ops[i] as Record<string, unknown>
      const kind = typeof op?.op === 'string' ? op.op : ''
      const key = typeof op?.key === 'string' ? op.key : ''
      const collection = typeof op?.collection === 'string' && op.collection ? op.collection : 'default'

      try {
        // ── per-op shape validation + authorization ──────────────────────
        if (kind === 'get' || kind === 'list') {
          const z = authorize(user, req, { scope: 'read' as ApiKeyScope, collection })
          if (!z.ok) {
            results.push({ ok: false, error: z.message ?? 'forbidden', code: z.code })
            continue
          }
        } else if (kind === 'set') {
          if (!key.trim()) {
            results.push({ ok: false, error: '`key` is required for set.', code: 'bad_request' })
            continue
          }
          if (op.value === undefined) {
            results.push({ ok: false, error: '`value` is required for set.', code: 'bad_request' })
            continue
          }
          const z = authorize(user, req, {
            scope: 'write' as ApiKeyScope,
            collection,
            bytesWritten: JSON.stringify(op.value ?? null).length,
          })
          if (!z.ok) {
            results.push({ ok: false, error: z.message ?? 'forbidden', code: z.code })
            continue
          }
        } else if (kind === 'delete') {
          if (!key.trim()) {
            results.push({ ok: false, error: '`key` is required for delete.', code: 'bad_request' })
            continue
          }
          const z = authorize(user, req, { scope: 'delete' as ApiKeyScope, collection })
          if (!z.ok) {
            results.push({ ok: false, error: z.message ?? 'forbidden', code: z.code })
            continue
          }
        } else {
          results.push({ ok: false, error: `Unknown op "${kind}" (get|set|delete|list).`, code: 'bad_request' })
          continue
        }

        // ── execute ───────────────────────────────────────────────────────
        if (kind === 'get') {
          const rec = await getKeyWithRehydrate(user, key, collection)
          results.push({ ok: true, record: rec })
        } else if (kind === 'list') {
          const records = await listKeysWithRehydrate(user, collection === 'default' ? undefined : collection)
          results.push({ ok: true, records, count: records.length })
        } else if (kind === 'set') {
          // DEFERRED: collected into ONE merged bulk write (single sync).
          const isPlainObject =
            op.value !== null && typeof op.value === 'object' && !Array.isArray(op.value)
          const value =
            isPlainObject || Array.isArray(op.value)
              ? op.value
              : coerceValue(String(op.value ?? '')).value
          pendingSetEntries.push({ key, value, collection })
          pendingSetIdx.push(results.length)
          results.push({ ok: true }) // placeholder — replaced by the bulk result
        } else if (kind === 'delete') {
          const res = await deleteKey(user, key, collection, 'v7-batch')
          results.push({ ok: true, ...res })
        }
      } catch (err) {
        results.push({
          ok: false,
          error: err instanceof Error ? err.message : 'op failed',
          code: 'op_error',
        })
      }
    }

    // ── merged execution of the deferred set-ops (ONE durability sync) ──────
    if (pendingSetEntries.length > 0) {
      try {
        const bulk = await setKeysBulk(user, pendingSetEntries, 'v7-batch')
        for (let j = 0; j < pendingSetIdx.length; j++) {
          const r = bulk.results[j]
          const idx = pendingSetIdx[j]
          if (r && r.ok) {
            results[idx] = { ok: true, record: r.record, durable: bulk.durable }
          } else {
            results[idx] = { ok: false, error: r?.error ?? 'set failed', code: 'op_error' }
          }
        }
      } catch (err) {
        for (const idx of pendingSetIdx) {
          results[idx] = {
            ok: false,
            error: err instanceof Error ? err.message : 'bulk set failed',
            code: 'op_error',
          }
        }
      }
    }

    perfLatency('op:v7.batch', p.totalMs())
    ctx.log({
      op: 'v7.batch',
      count: ops.length,
      ok: results.filter((r) => r.ok).length,
      perf: p.report(),
    })

    return ctx.ok({ results })
  },
})
