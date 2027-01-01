import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Share tokens (PRD §4.5) ──────────────────────────────────────────────
 *
 * GET /api/tokens — list your share tokens (masked: prefix only, never the
 *   secret) + status + scope + permissions.
 * POST /api/tokens — mint a token. Body:
 *   { scope: 'key'|'collection'|'account', collection?, key?,
 *     permissions: { read: true, write?: false }  (or mode: 'read'|'write'|'readwrite'),
 *     label?, ttlMinutes?, rateLimitPerMin?, ipAllowlist?: [ips] }
 * The SECRET value is returned exactly ONCE in the response — never again.
 * Read-only by default. Public ≠ write: write must be explicit.
 */
async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listShareTokens, shareTokenStatus } = await import('@/lib/data-store')
  const tokens = listShareTokens(cred.cred.user.dbUserId).map((t) => ({
    id: t.id,
    prefix: t.tokenPrefix,
    scope: t.scope,
    collection: t.collection,
    key: t.key ?? null,
    permissions: t.permissions,
    label: t.label ?? null,
    expiresAt: t.expiresAt ?? null,
    rateLimitPerMin: t.rateLimitPerMin ?? null,
    status: shareTokenStatus(t),
    createdAt: t.createdAt ?? null,
    lastUsedAt: t.lastUsedAt ?? null,
  }))
  return uok({ tokens, count: tokens.length })
}

async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const scope = (['key', 'collection', 'account'].includes(String(body.scope)) ? String(body.scope) : 'key') as 'key' | 'collection' | 'account'
  if (scope === 'key' && !body.key) return uerr('VALIDATION_ERROR', 'scope "key" requires `key` (and ideally `collection`).', 400)
  if (scope === 'collection' && !body.collection) return uerr('VALIDATION_ERROR', 'scope "collection" requires `collection`.', 400)
  if (scope === 'account' && cred.cred.kind !== 'api-key') {
    return uerr('PERMISSION_DENIED', 'Only the account API key can mint account-scoped tokens.', 403)
  }
  const { createShareTokenV2 } = await import('@/lib/data-store')
  // permissions: default read-only; write must be EXPLICIT.
  const perms = body.permissions && typeof body.permissions === 'object'
    ? (body.permissions as { read?: boolean; write?: boolean })
    : { read: true, write: false }
  const mode = String(body.mode ?? '')
  const permissions = mode === 'read' ? { read: true, write: false }
    : mode === 'write' ? { read: true, write: true }
    : mode === 'readwrite' ? { read: true, write: true }
    : { read: perms.read !== false, write: perms.write === true }
  try {
    const r = createShareTokenV2({
      dbUserId: cred.cred.user.dbUserId,
      scope,
      collection: body.collection ? String(body.collection) : undefined,
      key: body.key ? String(body.key) : undefined,
      permissions,
      label: body.label ? String(body.label) : null,
      ttlMinutes: body.ttlMinutes !== undefined && body.ttlMinutes !== null ? Number(body.ttlMinutes) : null,
      rateLimitPerMin: body.rateLimitPerMin !== undefined && body.rateLimitPerMin !== null ? Number(body.rateLimitPerMin) : null,
      ipAllowlist: Array.isArray(body.ipAllowlist) ? (body.ipAllowlist as string[]).map(String) : null,
    })
    return uok({
      id: r.record.id,
      token: r.token, // ← the ONE-TIME secret; store it now, it is never shown again
      scope, collection: r.record.collection, key: r.record.key ?? null,
      permissions: r.record.permissions, label: r.record.label ?? null,
      expiresAt: r.record.expiresAt ?? null,
      usage: 'Authorization: Bearer ' + r.token + '  (or X-Share-Token: ' + r.token + ')',
      warning: 'Save the token now — it is hashed server-side and cannot be retrieved later.',
    }, 201)
  } catch (e) {
    return uerr('VALIDATION_ERROR', e instanceof Error ? e.message : String(e), 400)
  }
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
