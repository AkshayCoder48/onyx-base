import { NextRequest } from 'next/server'
import { uerr, resolveCredential } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * GET /api/events — realtime change-feed (PRD §5.3, serverless-native SSE).
 *
 * Unlike a socket server, this is a long-poll→SSE bridge over the account's
 * durable rev (the same change-feed the dashboard uses): while nothing
 * changed the stream stays quiet (keep-alive comment every 15s); when ANY
 * change lands — via API, dashboard, or the Telegram bot — the client gets
 * a `change` event carrying the new rev, and refetches what it needs.
 *
 * Optional: ?collection= filters change events to one collection
 * (client-side refetch hint only — the rev itself is account-wide).
 */
export async function GET(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const collection = req.nextUrl.searchParams.get('collection')

  const { fetchAccountIndex } = await import('@/lib/telegram')
  const idx = await fetchAccountIndex(undefined, undefined, undefined, { fresh: false }).catch(() => null)
  const startRev = idx?.accounts?.[cred.cred.user.userId]?.messageId ?? 0
  const userId = cred.cred.user.userId

  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      let lastRev = startRev
      let closed = false
      const send = (event: string, data: unknown) => {
        if (closed) return
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
      }
      send('hello', { userId, rev: lastRev, collection: collection ?? null, at: new Date().toISOString() })
      const close = () => {
        if (closed) return
        closed = true
        clearInterval(ticker)
        clearInterval(keepAlive)
        try { controller.close() } catch { /* already closed */ }
      }
      req.signal.addEventListener('abort', close)
      // Keep-alive comment every 15s so proxies don't idle-kill the stream.
      const keepAlive = setInterval(() => {
        if (closed) return
        controller.enqueue(encoder.encode(': keep-alive\n\n'))
      }, 15_000)
      // Change-feed poll every 2s (cheap: the pin read is micro-cached
      // server-side; an idle stream costs near zero).
      const ticker = setInterval(async () => {
        if (closed) return
        try {
          const i = await fetchAccountIndex(undefined, undefined, undefined, { fresh: false }).catch(() => null)
          const rev = i?.accounts?.[userId]?.messageId ?? 0
          if (rev !== lastRev) {
            lastRev = rev
            send('change', { rev, at: new Date().toISOString(), note: 'Something in the account changed — refetch your queries.' })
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
