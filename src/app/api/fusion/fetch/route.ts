import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 120

/**
 * POST /api/fusion/fetch — import a remote file into storage.
 * Body: { url, bucket?, label? }
 * Full SSRF guard: private/loopback IPs refused, DNS rebinding checked,
 * redirects re-validated, size capped (20 MB default), timeouts applied.
 */
export const POST = withApiHandler({
  operation: 'fusion.fetch.import',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const body = (await req.json().catch(() => ({}))) as { url?: string; bucket?: string; label?: string }
    const { fetchImport } = await import('@/lib/fusion/files')
    const r = await fetchImport(user, String(body.url ?? ''), {
      bucket: body.bucket ?? null,
      label: body.label ?? null,
    })
    if (!r.ok) return ctx.fail(String(r.error), 400)
    return ctx.ok({ file: r.file })
  },
})

/** GET /api/fusion/fetch — import history (most recent 50). */
export const GET = withApiHandler({
  operation: 'fusion.fetch.history',
  handler: async (_req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { fetchHistory } = await import('@/lib/fusion/files')
    return ctx.ok({ history: await fetchHistory(user) })
  },
})
