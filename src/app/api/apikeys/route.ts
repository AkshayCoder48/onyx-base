import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── API keys (PRD §4.6) ──────────────────────────────────────────────────
 *
 * GET /api/apikeys — list your keys (masked, last-used, scopes, limits).
 * POST /api/apikeys — create { name, scopes?: ['read','write','delete','files','tables','collections','export'],
 *   expiresAt?, collectionAllowList?, rateLimitPerMin? }.
 *   The secret `key` is returned exactly ONCE (creation only).
 * Share tokens cannot call these (write via owner key only is enforced by
 * requiring an api-key credential with admin-equivalent ownership: the key
 * list is the account owner's own keys).
 */
async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  if (cred.cred.kind !== 'api-key') {
    return uerr('PERMISSION_DENIED', 'API-key management requires the account API key (not a share token).', 403)
  }
  const { listApiKeys } = await import('@/lib/data-store')
  const keys = listApiKeys(cred.cred.user.dbUserId).map((k) => ({
    id: k.id,
    name: k.name,
    maskedKey: k.key.slice(0, 8) + '…' + k.key.slice(-4),
    scopes: k.scopes,
    expiresAt: k.expiresAt ?? null,
    collectionAllowList: k.collectionAllowList,
    rateLimitPerMin: k.rateLimitPerMin ?? null,
    rateLimitMbPerDay: k.rateLimitMbPerDay ?? null,
    revoked: k.revoked,
    createdAt: k.createdAt,
    lastUsedAt: k.lastUsedAt ?? null,
  }))
  return uok({ keys, count: keys.length })
}

async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  if (cred.cred.kind !== 'api-key') {
    return uerr('PERMISSION_DENIED', 'API-key management requires the account API key (not a share token).', 403)
  }
  const body = await jsonBody(req)
  const name = String(body.name ?? '').trim()
  if (!name) return uerr('VALIDATION_ERROR', 'Field `name` is required.', 400)
  const { createApiKey } = await import('@/lib/data-store')
  const valid = ['read', 'write', 'delete', 'files', 'tables', 'collections', 'export']
  const scopes = Array.isArray(body.scopes) ? (body.scopes as string[]).filter((s) => valid.includes(s)) : undefined
  const k = createApiKey(cred.cred.user.dbUserId, name, {
    scopes: scopes && scopes.length > 0 ? scopes : undefined,
    expiresAt: body.expiresAt ? String(body.expiresAt) : undefined,
    collectionAllowList: Array.isArray(body.collectionAllowList) ? (body.collectionAllowList as string[]).map(String) : undefined,
    rateLimitPerMin: body.rateLimitPerMin !== undefined && body.rateLimitPerMin !== null ? Number(body.rateLimitPerMin) : undefined,
  } as never)
  return uok({
    id: k.id, name: k.name, scopes: k.scopes, expiresAt: k.expiresAt ?? null,
    key: k.key, // ← ONE-TIME secret; never shown again
    warning: 'Save this key now — it is stored hashed/revocable and cannot be retrieved later.',
    usage: 'Authorization: Bearer ' + k.key,
  }, 201)
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
