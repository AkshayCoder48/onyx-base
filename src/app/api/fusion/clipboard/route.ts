import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/fusion/clipboard — copyable reference formats.
 * Body: { fileId? | collection+key? | pasteId? } → links + curl snippets.
 */
export const POST = withApiHandler({
  operation: 'fusion.clipboard.refs',
  handler: async (req, ctx) => {
    const origin = new URL(req.url).origin
    const body = (await req.json().catch(() => ({}))) as { fileId?: string; collection?: string; key?: string; pasteId?: string }
    const out: Record<string, string> = {}
    if (body.fileId) {
      out.fileLink = `${origin}/f/${body.fileId}`
      out.fileApi = `curl ${origin}/api/files/${body.fileId} -H "Authorization: Bearer <key>"`
    }
    if (body.collection && body.key) {
      out.keyRef = `${body.collection}/${body.key}`
      out.keyApi = `curl "${origin}/api/v1/get?key=${encodeURIComponent(body.key)}&collection=${encodeURIComponent(body.collection)}" -H "Authorization: Bearer <key>"`
    }
    if (body.pasteId) out.pasteLink = `${origin}/api/fusion/paste?id=${body.pasteId}`
    out.origin = origin
    if (Object.keys(out).length === 1) return ctx.fail('Provide at least one of `fileId`, `collection`+`key`, or `pasteId`.', 400)
    return ctx.ok({ refs: out })
  },
})
