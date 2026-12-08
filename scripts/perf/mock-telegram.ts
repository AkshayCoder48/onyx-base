/**
 * OnyxBase local perf rig — mock Telegram Bot API.
 *
 * Implements the exact Bot API subset OnyxBase uses, with a configurable
 * per-call latency (default 250ms — the measured Vercel↔api.telegram.org
 * RTT) and an audit surface:
 *   GET  /__stats  → per-method call counts + message/file census
 *   POST /__reset  → wipe all state
 *
 * Usage: bun scripts/perf/mock-telegram.ts [port] [latencyMs]
 */
export {}

const PORT = Number(process.argv[2] || 4010)
const LATENCY_MS = Number(process.argv[3] ?? 250)

interface RigMessage {
  id: number
  text: string | null
  caption: string | null
  document?: { fileId: string; bytes: Uint8Array; fileName: string; size: number }
  deleted: boolean
}

// Boot epoch: file ids stay unique across /__reset (real Telegram never
// reuses file ids — a reset + id reuse made the app's 55-min URL cache serve
// stale paths → spurious 502s mid-test that production can never hit).
const BOOT_EPOCH = Date.now().toString(36)

const state = {
  nextId: 1,
  messages: new Map<number, RigMessage>(),
  pinnedId: null as number | null,
  filesByPath: new Map<string, number>(),
  counts: {} as Record<string, number>,
  /** Fault injection: make the next N Bot API calls 429 with retry_after. */
  throttleRemaining: 0,
  throttleRetryAfter: 3,
}

function bump(method: string) {
  state.counts[method] = (state.counts[method] ?? 0) + 1
}

async function latency() {
  if (LATENCY_MS > 0) await new Promise((r) => setTimeout(r, LATENCY_MS))
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const rawUrl = new URL(req.url)
    // Bot API paths arrive as /bot<token>/<method> — strip the token segment
    // so the handlers below match both cloud-style and bare paths.
    const botMatch = /^\/bot[^/]+\/(.+)$/.exec(rawUrl.pathname)
    const url = botMatch ? new URL(`${rawUrl.origin}/${botMatch[1]}${rawUrl.search}`) : rawUrl

    // ── audit surface ────────────────────────────────────────────────────
    if (url.pathname === '/__stats') {
      return json({
        ok: true,
        latencyMs: LATENCY_MS,
        counts: state.counts,
        messages: state.messages.size,
        documents: [...state.messages.values()].filter((m) => m.document).length,
        pinnedId: state.pinnedId,
        // Document census (audit): every uploaded document's fileName +
        // caption + deleted flag — lets regression tests assert EXACTLY which
        // channels were written to the chat (e.g. "no v5-delta documents").
        documentsCensus: [...state.messages.values()]
          .filter((m) => m.document)
          .map((m) => ({
            messageId: m.id,
            fileName: m.document!.fileName,
            caption: m.caption,
            bytes: m.document!.size,
            deleted: m.deleted,
          })),
      })
    }
    if (url.pathname === '/__reset') {
      state.nextId = 1
      state.messages.clear()
      state.pinnedId = null
      state.filesByPath.clear()
      state.counts = {}
      state.throttleRemaining = 0
      return json({ ok: true, reset: true })
    }
    // ── fault injection: arm a synthetic 429 window ──────────────────────
    if (url.pathname === '/__throttle') {
      const secs = Number(url.searchParams.get('secs') ?? '3')
      const calls = Number(url.searchParams.get('calls') ?? '6')
      state.throttleRetryAfter = Math.max(1, Math.min(secs, 120))
      state.throttleRemaining = Math.max(0, calls)
      return json({ ok: true, armed: true, retryAfter: state.throttleRetryAfter, calls: state.throttleRemaining })
    }

    // ── file download (no latency — CDN-ish) ─────────────────────────────
    const fileMatch = /^\/file\/bot[^/]+\/(.+)$/.exec(rawUrl.pathname)
    if (fileMatch) {
      const msgId = state.filesByPath.get(fileMatch[1])
      const msg = msgId !== undefined ? state.messages.get(msgId) : undefined
      if (msg?.document) return new Response(msg.document.bytes)
      return json({ ok: false, error: 'file not found' }, 404)
    }

    await latency()

    // ── fault injection: synthetic 429s (Telegram per-chat limit shape) ──
    if (state.throttleRemaining > 0 && !url.pathname.startsWith('/__')) {
      state.throttleRemaining -= 1
      bump('THROTTLED_429')
      return json(
        { ok: false, description: `Too Many Requests: retry after ${state.throttleRetryAfter}`, parameters: { retry_after: state.throttleRetryAfter } },
        429,
      )
    }

    // ── getMe (health pings) ─────────────────────────────────────────────
    if (url.pathname === '/getMe') {
      bump('getMe')
      return json({ ok: true, result: { id: 1, is_bot: true, first_name: 'RigBot', username: 'rig_bot' } })
    }

    // ── GET methods ──────────────────────────────────────────────────────
    if (url.pathname === '/getChat') {
      bump('getChat')
      const pinned = state.pinnedId !== null ? state.messages.get(state.pinnedId) : undefined
      return json({
        ok: true,
        result: {
          type: 'channel',
          title: 'rig',
          pinned_message: pinned
            ? {
                message_id: pinned.id,
                text: pinned.text,
                caption: pinned.caption,
                document: pinned.document
                  ? {
                      file_id: pinned.document.fileId,
                      file_unique_id: pinned.document.fileId,
                      file_name: pinned.document.fileName,
                      mime_type: 'application/gzip',
                      file_size: pinned.document.size,
                    }
                  : undefined,
              }
            : undefined,
        },
      })
    }

    if (url.pathname === '/getFile') {
      bump('getFile')
      const fileId = url.searchParams.get('file_id') || ''
      for (const m of state.messages.values()) {
        if (m.document?.fileId === fileId) {
          const path = `rig/${fileId}`
          state.filesByPath.set(path, m.id)
          return json({ ok: true, result: { file_id: fileId, file_path: path, file_size: m.document.size } })
        }
      }
      return json({ ok: false, description: 'file not found' })
    }

    // ── POST methods (JSON) ─────────────────────────────────────────────
    if (
      req.method === 'POST' &&
      ['/sendMessage', '/editMessageText', '/pinChatMessage', '/deleteMessage', '/unpinChatMessage'].includes(
        url.pathname,
      )
    ) {
      bump(url.pathname.slice(1))
      let body: Record<string, unknown> = {}
      try {
        body = (await req.json()) as Record<string, unknown>
      } catch {
        return json({ ok: false, description: 'bad json' })
      }

      if (url.pathname === '/sendMessage') {
        const id = state.nextId++
        const text = typeof body.text === 'string' ? body.text : null
        state.messages.set(id, { id, text, caption: null, deleted: false })
        return json({ ok: true, result: { message_id: id } })
      }

      if (url.pathname === '/editMessageText') {
        const id = Number(body.message_id)
        const msg = state.messages.get(id)
        if (!msg || msg.deleted) return json({ ok: false, description: 'message to edit not found' })
        if (msg.document) return json({ ok: false, description: 'there is no text in the message to edit' })
        const newText = String(body.text ?? '')
        if (msg.text === newText) return json({ ok: false, description: 'message is not modified' })
        msg.text = newText
        return json({ ok: true, result: { message_id: id } })
      }

      if (url.pathname === '/editMessageCaption') {
        bump('editMessageCaption')
        const id = Number(body.message_id)
        const msg = state.messages.get(id)
        if (!msg || msg.deleted || !msg.document) return json({ ok: false, description: 'message to edit not found' })
        return json({ ok: true, result: { message_id: id } })
      }

      if (url.pathname === '/pinChatMessage') {
        const id = Number(body.message_id)
        if (!state.messages.has(id)) return json({ ok: false, description: 'message to pin not found' })
        state.pinnedId = id
        return json({ ok: true, result: true })
      }

      if (url.pathname === '/unpinChatMessage') {
        state.pinnedId = null
        return json({ ok: true, result: true })
      }

      if (url.pathname === '/deleteMessage') {
        const id = Number(body.message_id)
        const msg = state.messages.get(id)
        if (!msg || msg.deleted) return json({ ok: false, description: 'message to delete not found' })
        msg.deleted = true
        // Free the document bytes — write-and-replace churn deletes
        // superseded shards; without this the rig's RAM grows with every
        // replaced document during large benchmarks.
        if (msg.document) msg.document.bytes = new Uint8Array(0)
        if (state.pinnedId === id) state.pinnedId = null
        return json({ ok: true, result: true })
      }
    }

    // ── sendDocument (multipart) ────────────────────────────────────────
    if (req.method === 'POST' && url.pathname === '/sendDocument') {
      bump('sendDocument')
      try {
        const form = await req.formData()
        const doc = form.get('document')
        const caption = form.get('caption')
        const fileName = (form.get('filename') as string) || 'doc.bin'
        if (!(doc instanceof File)) return json({ ok: false, description: 'missing document' })
        const bytes = new Uint8Array(await doc.arrayBuffer())
        const id = state.nextId++
        const fileId = `rig-${BOOT_EPOCH}-file-${id}`
        state.messages.set(id, {
          id,
          text: null,
          caption: typeof caption === 'string' ? caption : null,
          document: { fileId, bytes, fileName: doc.name || fileName, size: bytes.length },
          deleted: false,
        })
        return json({
          ok: true,
          result: {
            message_id: id,
            document: {
              file_id: fileId,
              file_unique_id: fileId,
              file_name: doc.name || fileName,
              mime_type: doc.type || 'application/octet-stream',
              file_size: bytes.length,
            },
          },
        })
      } catch (err) {
        return json({ ok: false, description: `multipart failed: ${err}` })
      }
    }

    return json({ ok: false, description: `rig: unsupported ${req.method} ${url.pathname}` }, 404)
  },
})

console.log(`[mock-telegram] listening on :${PORT} (latency ${LATENCY_MS}ms)`)
process.on('SIGTERM', () => {
  server.stop(true)
  process.exit(0)
})
