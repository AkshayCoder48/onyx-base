import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/query — simple, safe collection query (PRD §5.5: equality
 * filters + sort + pagination — deliberately NOT a SQL-like language).
 *
 * Body:
 *   { collection?, where?: { field: value | {$gt,$gte,$lt,$lte,$ne,$in} },
 *     orderBy?: 'field' | '-field' (desc), limit?, offset?, fields?: ['a','b'],
 *     prefix?: 'key-prefix' }
 *
 * `where` paths use dot-notation into object values (`user.plan`). String,
 * number, boolean compared by ===; $in takes an array. Everything runs
 * server-side over the account's own records only.
 */
async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const { targetCollection } = await import('@/lib/unified-api')
  const { collection, err } = targetCollection(cred.cred, body.collection as string | undefined ?? (body.space as string | undefined))
  if (err) return err

  const { listKeys } = await import('@/lib/kv')
  let items = await listKeys(cred.cred.user, collection)
  const prefix = typeof body.prefix === 'string' ? body.prefix : ''
  if (prefix) items = items.filter((i) => i.key.startsWith(prefix))

  // where filters
  const where = (body.where && typeof body.where === 'object' && !Array.isArray(body.where) ? body.where : null) as Record<string, unknown> | null
  if (where) {
    items = items.filter((item) => {
      for (const [path, cond] of Object.entries(where)) {
        const actual = getPath(item.value, path)
        if (!matchCond(actual, cond)) return false
      }
      return true
    })
  }

  // orderBy ('field' asc | '-field' desc; missing values sort last)
  const orderBy = typeof body.orderBy === 'string' ? body.orderBy : ''
  if (orderBy) {
    const desc = orderBy.startsWith('-')
    const field = desc ? orderBy.slice(1) : orderBy
    items = [...items].sort((a, b) => {
      const av = getPath(a.value, field)
      const bv = getPath(b.value, field)
      const an = av === null || av === undefined
      const bn = bv === null || bv === undefined
      if (an && bn) return 0
      if (an) return 1
      if (bn) return -1
      const r = av < bv ? -1 : av > bv ? 1 : 0
      return desc ? -r : r
    })
  }

  const total = items.length
  const limit = Math.min(Math.max(Number(body.limit ?? 50), 1), 500)
  const offset = Math.max(Number(body.offset ?? 0), 0)
  let page = items.slice(offset, offset + limit)

  // field selection
  const fields = Array.isArray(body.fields) ? (body.fields as string[]).map(String) : null
  if (fields) {
    page = page.map((i) => {
      const v = (i.value && typeof i.value === 'object' && !Array.isArray(i.value)) ? (i.value as Record<string, unknown>) : {}
      const picked: Record<string, unknown> = {}
      for (const f of fields) picked[f] = v[f]
      return { ...i, value: picked }
    })
  }

  return uok({ items: page, total, limit, offset, collection, matched: total })
}

function getPath(value: unknown, path: string): unknown {
  let cur: unknown = value
  for (const seg of path.split('.')) {
    if (cur && typeof cur === 'object' && !Array.isArray(cur) && seg in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[seg]
    } else if (/^\d+$/.test(seg) && Array.isArray(cur)) {
      cur = cur[Number(seg)]
    } else {
      return undefined
    }
  }
  return cur
}

function matchCond(actual: unknown, cond: unknown): boolean {
  if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
    for (const [op, want] of Object.entries(cond as Record<string, unknown>)) {
      switch (op) {
        case '$gt': if (!(typeof actual === 'number' && typeof want === 'number' && actual > want) && !(typeof actual === 'string' && typeof want === 'string' && actual > want)) return false; break
        case '$gte': if (!(typeof actual === 'number' && typeof want === 'number' && actual >= want) && !(typeof actual === 'string' && typeof want === 'string' && actual >= want)) return false; break
        case '$lt': if (!(typeof actual === 'number' && typeof want === 'number' && actual < want) && !(typeof actual === 'string' && typeof want === 'string' && actual < want)) return false; break
        case '$lte': if (!(typeof actual === 'number' && typeof want === 'number' && actual <= want) && !(typeof actual === 'string' && typeof want === 'string' && actual <= want)) return false; break
        case '$ne': if (JSON.stringify(actual) === JSON.stringify(want)) return false; break
        case '$in': if (!Array.isArray(want) || !want.some((w) => JSON.stringify(actual) === JSON.stringify(w))) return false; break
        default: return false // unknown operator = no match (fail closed)
      }
    }
    return true
  }
  return JSON.stringify(actual) === JSON.stringify(cond)
}

export const POST = withAccount(POST_handler)
