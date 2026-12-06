import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail, getPublicOrigin } from '@/lib/auth'
import { v7Ok } from '@/lib/v7'
import {
  listShareTokens,
  createShareTokenV2,
  publicShareTokenView,
  shareTokenStatus,
  resolveChatId,
  SHARE_TOKEN_PERMISSIONS,
  type ShareTokenPermissions,
} from '@/lib/data-store'
import { logAction, convergeAccountView } from '@/lib/kv'
import { sendEventMessage } from '@/lib/telegram'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/dashboard/share-tokens — list the developer's share tokens with
 * computed status (active / expired / revoked), permissions, usage and
 * last-used info.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const origin = getPublicOrigin(req)
  // Read-your-writes: converge with the durable tip before answering.
  const forceFresh = req.nextUrl.searchParams.get('fresh') === '1'
  await convergeAccountView(user, { forceFresh })
  const tokens = listShareTokens(user.dbUserId).map((t) => ({
    ...publicShareTokenView(t, origin),
    status: shareTokenStatus(t),
  }))
  return v7Ok(
    {
      shareTokens: tokens,
      summary: {
        total: tokens.length,
        active: tokens.filter((t) => t.status === 'active').length,
        expired: tokens.filter((t) => t.status === 'expired').length,
        revoked: tokens.filter((t) => t.status === 'revoked').length,
      },
    },
    req.headers.get('if-none-match'),
  )
}

/**
 * POST /api/dashboard/share-tokens — mint a V3 share token.
 *
 * Body:
 *   {
 *     "scope": "key" | "collection" | "account",   // default "key"
 *     "collection": "default",                     // for key/collection scope
 *     "key": "leaderboard",                        // required for scope "key"
 *     "permissions": { "read": true, "write": true, ... , "full": false },
 *     "label": "Public leaderboard",
 *     "ttlMinutes": 60,                            // null/0 = never
 *     "rateLimitPerMin": 30,
 *     "allowedOps": ["set","incr","append"],
 *     "maxValueLength": 4096, "incrMin": 0, "incrMax": 9999,
 *     "ipAllowlist": ["1.2.3.4"]
 *   }
 *
 * Response carries the PLAINTEXT token exactly ONCE (copy it then — it is
 * stored only as a hash).
 */
export async function POST(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const body = await req.json().catch(() => ({}))

  const scope =
    body.scope === 'collection' || body.scope === 'account' || body.scope === 'key'
      ? body.scope
      : 'key'
  const collection =
    (typeof body.collection === 'string' && body.collection.trim()) || 'default'
  const key = typeof body.key === 'string' ? body.key.trim() : ''
  if (scope === 'key' && !key) return fail('`key` is required for scope "key".', 400)
  if (scope === 'collection' && (!collection || collection === '*')) {
    return fail('`collection` is required for scope "collection".', 400)
  }

  // Permissions: object of known flags; empty → default read-only.
  // LEGACY COMPAT: a plain `mode` field (pre-V3 clients) maps onto flags.
  let permissions: ShareTokenPermissions = { read: true }
  if (body.permissions && typeof body.permissions === 'object') {
    const raw = body.permissions as Record<string, unknown>
    const parsed: ShareTokenPermissions = {}
    for (const p of SHARE_TOKEN_PERMISSIONS) {
      if (raw[p] === true) (parsed as Record<string, boolean>)[p] = true
    }
    if (Object.keys(parsed).length > 0) permissions = parsed
  } else if (body.mode === 'write' || body.mode === 'readwrite') {
    permissions = { write: true, update: true, delete: true, ...(body.mode === 'readwrite' ? { read: true } : {}) }
  }

  const label =
    typeof body.label === 'string' && body.label.trim() ? body.label.trim() : null
  const ttlMinutes =
    typeof body.ttlMinutes === 'number' && body.ttlMinutes > 0 ? body.ttlMinutes : null
  const rateLimitPerMin =
    typeof body.rateLimitPerMin === 'number' && body.rateLimitPerMin > 0
      ? Math.floor(body.rateLimitPerMin)
      : null
  let allowedOps: ('set' | 'incr' | 'append')[] = ['set', 'incr', 'append']
  if (Array.isArray(body.allowedOps) && body.allowedOps.length > 0) {
    const filtered = (body.allowedOps as string[]).filter(
      (o) => o === 'set' || o === 'incr' || o === 'append',
    ) as ('set' | 'incr' | 'append')[]
    if (filtered.length > 0) allowedOps = filtered
  }
  const maxValueLength =
    typeof body.maxValueLength === 'number' && body.maxValueLength > 0
      ? Math.floor(body.maxValueLength)
      : null
  const incrMin = typeof body.incrMin === 'number' ? body.incrMin : null
  const incrMax = typeof body.incrMax === 'number' ? body.incrMax : null
  const ipAllowlist =
    Array.isArray(body.ipAllowlist) && body.ipAllowlist.length > 0
      ? (body.ipAllowlist as string[]).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
      : null

  let created: { record: ReturnType<typeof createShareTokenV2>['record']; token: string }
  try {
    created = createShareTokenV2({
      dbUserId: user.dbUserId,
      scope,
      collection,
      key,
      permissions,
      label,
      ttlMinutes,
      rateLimitPerMin,
      allowedOps,
      maxValueLength,
      incrMin,
      incrMax,
      ipAllowlist,
    })
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'Token creation failed.', 400)
  }

  const origin = getPublicOrigin(req)
  await logAction(
    user,
    'share.create',
    key || collection,
    `scope=${scope} perms=${JSON.stringify(permissions)} collection=${collection}${rateLimitPerMin ? ` limit=${rateLimitPerMin}/min` : ''}${ttlMinutes ? ` ttl=${ttlMinutes}m` : ''}`,
    'dashboard',
  )

  void sendEventMessage(
    {
      owner: user.userId,
      event: 'share.create',
      detail: `${scope} · ${scope === 'key' ? `${collection}/${key}` : collection}${label ? ` · ${label}` : ''}`,
      source: 'dashboard',
      ts: Math.floor(Date.now() / 1000),
    },
    resolveChatId(user.dbUserId),
  )

  return ok({
    shareToken: publicShareTokenView(created.record, origin),
    /** ONE-TIME plaintext — copy now; only the hash is stored. */
    token: created.token,
    readUrl: `${origin}/v1/share/${created.token}`,
    writeUrl: `${origin}/v1/write/${created.token}`,
  })
}
