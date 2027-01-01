import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/** GET /api/apikeys/{id} — one key's metadata (never the secret). */
async function GET_handler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  if (cred.cred.kind !== 'api-key') return uerr('PERMISSION_DENIED', 'API-key management requires the account API key.', 403)
  const { listApiKeys } = await import('@/lib/data-store')
  const k = listApiKeys(cred.cred.user.dbUserId).find((x) => x.id === id)
  if (!k) return uerr('KEY_NOT_FOUND', `API key "${id}" not found.`, 404)
  return uok({ id: k.id, name: k.name, maskedKey: k.key.slice(0, 8) + '…' + k.key.slice(-4), scopes: k.scopes, expiresAt: k.expiresAt ?? null, collectionAllowList: k.collectionAllowList, rateLimitPerMin: k.rateLimitPerMin ?? null, revoked: k.revoked, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt ?? null })
}

/** PATCH /api/apikeys/{id} — update scopes/limits/expiry { rotate: true } rotates the secret (returned once). */
async function PATCH_handler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  if (cred.cred.kind !== 'api-key') return uerr('PERMISSION_DENIED', 'API-key management requires the account API key.', 403)
  const body = await jsonBody(req)
  const { updateApiKey } = await import('@/lib/data-store')
  const valid = ['read', 'write', 'delete', 'files', 'tables', 'collections', 'export']
  const r = updateApiKey(cred.cred.user.dbUserId, id, {
    scopes: Array.isArray(body.scopes) ? (body.scopes as string[]).filter((s) => valid.includes(s)) : undefined,
    expiresAt: body.expiresAt !== undefined ? (body.expiresAt ? String(body.expiresAt) : null) : undefined,
    collectionAllowList: body.collectionAllowList !== undefined ? (Array.isArray(body.collectionAllowList) ? (body.collectionAllowList as string[]).map(String) : []) : undefined,
    rateLimitPerMin: body.rateLimitPerMin !== undefined ? Number(body.rateLimitPerMin) : undefined,
  } as never)
  if (!r) return uerr('KEY_NOT_FOUND', `API key "${id}" not found.`, 404)
  return uok({ id: r.id, name: r.name, scopes: r.scopes, expiresAt: r.expiresAt ?? null, collectionAllowList: r.collectionAllowList, rateLimitPerMin: r.rateLimitPerMin ?? null, updated: true })
}

/** DELETE /api/apikeys/{id} — revoke instantly. */
async function DELETE_handler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  if (cred.cred.kind !== 'api-key') return uerr('PERMISSION_DENIED', 'API-key management requires the account API key.', 403)
  const { revokeApiKey } = await import('@/lib/data-store')
  const k = revokeApiKey(cred.cred.user.dbUserId, id)
  if (!k) return uerr('KEY_NOT_FOUND', `API key "${id}" not found.`, 404)
  return uok({ revoked: true, id, name: k.name, revokedAt: new Date().toISOString() })
}

export const GET = withAccount(GET_handler)
export const PATCH = withAccount(PATCH_handler)
export const DELETE = withAccount(DELETE_handler)
