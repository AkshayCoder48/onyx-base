import { NextRequest } from 'next/server'
import { uerr, resolveCredential } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * ── Realtime API (PRD §2 "Realtime" + §7 priority 1) ───────────────────────
 *
 * Serverless-native realtime over SSE (the PRD explicitly allows "WebSockets
 * OR SSE"; SSE survives Vercel with zero persistent workers).
 *
 * GET /api/realtime — one SSE stream with:
 *   - `hello`                 — your userId + starting rev.
 *   - `change`                — account rev bumped: something changed. Fields:
 *                              { kind, collection?, key? } when the change
 *                              originated from this API surface, else {}
 *                              (refetch your queries — the PRD's "listen"
 *                              model, minus paying for a socket server).
 *   - `keep-alive` comments   — every 15s so proxies don't kill the stream.
 *
 * Filters (the PRD's subscription granularity):
 *   ?collection=<name>   — only events for that collection.
 *   ?key=<name>          — only events for that key (implies collection).
 *   ?watch=<k1,k2>       — multiple keys.
 *
 * `change` events from /api/keys|atomic|batch carries the event shape from
 * kv.ts notifyRealtime: { event: set|delete, collection, key } — stored in
 * the account rev stream, so THIS route reads them back out per filter.
 * Changes made via the dashboard/bot still bump the rev (a bare `change`
 * with no shape) — clients refetch their queries.
 */

interface RtShape { event?: string; collection?: string; key?: string }

export async function GET(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const p = req.nextUrl.searchParams
  const collection = p.get('collection')
  const key = p.get('key')
  const watch = (p.get('watch') ?? '').split(',').map((s) => s.trim()).filter(Boolean)

  const { fetchAccountIndex } = await import('@/lib/telegram')
  const idx = await fetchAccountIndex(undefined, undefined, undefined, { fresh: false }).catch(() => null)
  const startRev = idx?.accounts?.[cred.cred.user.userId]?.messageId ?? 0
  const userId = cred.cred.user.userId

  /** Does a change event pass the client's subscription filters? */
  const passes = (shape: RtShape): boolean => {
    if (collection && (shape.collection ?? undefined) !== collection) return false
    if (key && (shape.key ?? undefined) !== key) return false
    if (watch.length && !(shape.key && watch.includes(shape.key))) return false
    return true
  }

  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      let lastRev = startRev
      let lastShape: RtShape | null = null
      let closed = false
      const send = (event: string, data: unknown) => {
        if (closed) return
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
      }
      send('hello', {
        userId,
        rev: lastRev,
        filter: { collection: collection ?? null, key: key ?? null, watch: watch.length ? watch : null },
        note: 'Subscribed — change events follow. Refetch on change (PRD realtime model).',
        at: new Date().toISOString(),
      })
      const close = () => {
        if (closed) return
        closed = true
        clearInterval(ticker)
        clearInterval(keepAlive)
        try { controller.close() } catch { /* already closed */ }
      }
      req.signal.addEventListener('abort', close)
      const keepAlive = setInterval(() => {
        if (closed) return
        controller.enqueue(encoder.encode(': keep-alive\n\n'))
      }, 15_000)
      // Change-feed poll every 2s (cheap pin read, micro-cached server-side).
      const ticker = setInterval(async () => {
        if (closed) return
        try {
          const i = await fetchAccountIndex(undefined, undefined, undefined, { fresh: false }).catch(() => null)
          const rev = i?.accounts?.[userId]?.messageId ?? 0
          if (rev !== lastRev) {
            lastRev = rev
            // When the bump was caused by an API mutation, kv.ts stored the
            // event shape; read it back so clients get document-level detail.
            const shape: RtShape = {}
            try {
              const { getKey } = await import('@/lib/kv')
              const meta = await getKey(cred.cred.user, '__realtime:last', '__system__').catch(() => null)
              const v = (meta?.value ?? null) as RtShape | null
              if (v && typeof v === 'object' && (v.event || v.collection || v.key)) shape.event = v.event; shape.collection = v?.collection; shape.key = v?.key
              lastShape = v ?? null
            } catch { /* shape is best-effort */ }
            const merged: RtShape = { ...(shape ?? {}), ...(lastShape ?? {}) }
            if (passes(merged) || Object.keys(merged).length === 0) {
              send('change', { rev, ...merged, at: new Date().toISOString() })
            }
          }
        } catch { /* transient */ }
      }, 2_000)
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  })
}
