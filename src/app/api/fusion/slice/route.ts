import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/fusion/slice?collection=&key= — read a portion of a key.
 *   mode=text: start,end | fromLine,toLine | page,pageSize
 *   mode=json: path (dot-path / JSONPath subset)
 *   mode=auto: JSON values parse automatically.
 * POST /api/fusion/slice — edit a portion of a key.
 *   { collection, key, op: 'text-replace'|'text-append'|'text-delete'|'json-set'|'json-insert'|'json-remove'|'json-append'|'json-range', ... }
 *   `expectedUpdatedAt` guards against concurrent modification (409).
 */
export const GET = withApiHandler({
  operation: 'fusion.slice.read',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { sliceRead } = await import('@/lib/fusion/slice')
    const p = req.nextUrl.searchParams
    const collection = p.get('collection') ?? 'default'
    const key = p.get('key') ?? ''
    if (!key) return ctx.fail('Query parameter `key` is required.', 400)
    const mode = p.get('mode')
    const r = await sliceRead(user, collection, key, {
      mode: mode === 'json' || mode === 'text' ? mode : 'auto',
      start: p.get('start') !== null ? Number(p.get('start')) : undefined,
      end: p.get('end') !== null ? Number(p.get('end')) : undefined,
      fromLine: p.get('fromLine') !== null ? Number(p.get('fromLine')) : undefined,
      toLine: p.get('toLine') !== null ? Number(p.get('toLine')) : undefined,
      page: p.get('page') !== null ? Number(p.get('page')) : undefined,
      pageSize: p.get('pageSize') !== null ? Number(p.get('pageSize')) : undefined,
      path: p.get('path') ?? undefined,
    })
    if (!r.ok) return ctx.fail(String(r.error), 404)
    return ctx.ok({ read: r.read })
  },
})

export const POST = withApiHandler({
  operation: 'fusion.slice.edit',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const { sliceEdit } = await import('@/lib/fusion/slice')
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const collection = String(body.collection ?? 'default')
    const key = String(body.key ?? '')
    const editKind = String(body.op ?? body.editKind ?? 'json-set')
    if (!key) return ctx.fail('Field `key` is required.', 400)
    const r = await sliceEdit(user, collection, key, {
      kind: editKind as never,
      start: body.start !== undefined ? Number(body.start) : 0,
      end: body.end !== undefined ? Number(body.end) : 0,
      replacement: body.replacement !== undefined ? String(body.replacement) : '',
      text: body.text !== undefined ? String(body.text) : '',
      path: body.path ? String(body.path) : '',
      value: body.value,
    } as never, {
      expectedUpdatedAt: body.expectedUpdatedAt ? String(body.expectedUpdatedAt) : undefined,
    })
    if (!r.ok) return ctx.fail(String(r.error), r.status ?? 400)
    return ctx.ok({ updatedAt: r.newUpdatedAt, preview: r.preview, note: r.note })
  },
})
