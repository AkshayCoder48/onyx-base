import { NextRequest } from 'next/server'
import { withAccount } from '@/lib/account'
import { authenticateOrRespond, authorize, authorizeFailResponse, fail, ok } from '@/lib/auth'
import { COMMANDS, CommandError, execute, type Backend, type CommandInput } from '@/lib/kvdb/commands'
import { deleteRecord, listRecords, upsertRecord, findRecord, isSystemCollection } from '@/lib/data-store'

export const runtime = 'nodejs'

const READS = new Set(['GET', 'MGET', 'EXISTS', 'KEYS', 'SCAN', 'TTL', 'NAMESPACES'])

const split = (k: string) => {
  const i = k.indexOf(':', 4)
  return { collection: k.slice(4, i), key: k.slice(i + 1) }
}
const decode = (value: string, type: string): unknown => {
  if (type === 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

/** The command surface shares records with /api/kv, /v1 and the dashboard. */
function backend(dbUserId: string, publicId: string): Backend {
  const alive = (r: { expiresAt?: string | null }) => !r.expiresAt || Date.parse(r.expiresAt) > Date.now()
  return {
    peek(k) {
      const { collection, key } = split(k)
      const r = findRecord(dbUserId, collection, key)
      if (!r || !alive(r)) return undefined
      return { key: k, value: decode(r.value, r.valueType), expiresAt: r.expiresAt ? Date.parse(r.expiresAt) : 0 }
    },
    all: () => listRecords(dbUserId).filter((r) => alive(r) && !isSystemCollection(r.collection)).map((r) => ({ key: `rec:${r.collection}:${r.key}` })),
    commit(changes) {
      for (const c of changes) {
        const { collection, key } = split(c.key)
        if (c.value === undefined) {
          deleteRecord(dbUserId, collection, key)
          continue
        }
        const type = typeof c.value === 'string' ? 'string' : Array.isArray(c.value) || (c.value && typeof c.value === 'object') ? 'json' : typeof c.value
        const { record } = upsertRecord(dbUserId, publicId, { collection, key, value: typeof c.value === 'string' ? c.value : JSON.stringify(c.value), valueType: type })
        record.expiresAt = c.expiresAt ? new Date(c.expiresAt).toISOString() : null
      }
    },
  }
}

export const GET = () => Response.json({ ok: true, commands: COMMANDS, usage: 'POST { cmd, namespace?, key?, value?, ... }' })

/** POST /api/v10/kv — success is returned only after Telegram confirmed the write. */
export const POST = withAccount(async (req: NextRequest) => {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const input = (await req.json().catch(() => null)) as CommandInput | null
  if (!input?.cmd) return fail('JSON body with "cmd" is required.')
  const cmd = String(input.cmd).toUpperCase()
  const namespace = input.namespace || 'default'
  if (isSystemCollection(namespace)) return fail('That namespace is reserved.', 403)
  const scope = READS.has(cmd) ? 'read' : ['DELETE', 'MDELETE', 'FLUSH'].includes(cmd) ? 'delete' : 'write'
  const z = authorize(auth.user, req, { scope, collection: namespace })
  if (!z.ok) return authorizeFailResponse(z)
  const started = performance.now()
  try {
    const result = await execute(backend(auth.user.dbUserId, auth.user.userId), input)
    return ok({ result, serviceMs: Math.round((performance.now() - started) * 100) / 100 })
  } catch (e) {
    if (e instanceof CommandError) return fail(e.message)
    throw e
  }
})
