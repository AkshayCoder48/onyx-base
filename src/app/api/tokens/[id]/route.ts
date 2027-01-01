import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/** GET /api/tokens/{id} — one token's metadata (secret never shown again). */
async function GET_handler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { findShareTokenById, shareTokenStatus } = await import('@/lib/data-store')
  const t = findShareTokenById(cred.cred.user.dbUserId, id)
  if (!t) return uerr('TOKEN_NOT_FOUND', `Token "${id}" not found.`, 404)
  return uok({
    id: t.id, prefix: t.tokenPrefix, scope: t.scope, collection: t.collection, key: t.key ?? null,
    permissions: t.permissions, label: t.label ?? null, expiresAt: t.expiresAt ?? null,
    rateLimitPerMin: t.rateLimitPerMin ?? null, allowedOps: t.allowedOps, status: shareTokenStatus(t),
    createdAt: t.createdAt, lastUsedAt: t.lastUsedAt ?? null, useCount: t.useCount ?? 0,
  })
}

/** PATCH /api/tokens/{id} — rotate (regenerate) { rotate: true } or update label/expiry. Body: { rotate?, label?, ttlMinutes? } */
async function PATCH_handler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const { findShareTokenById, updateShareToken, regenerateShareToken } = await import('@/lib/data-store')
  const existing = findShareTokenById(cred.cred.user.dbUserId, id)
  if (!existing) return uerr('TOKEN_NOT_FOUND', `Token "${id}" not found.`, 404)
  if (body.rotate === true) {
    const r = regenerateShareToken(cred.cred.user.dbUserId, id)
    if (!r) return uerr('OPERATION_FAILED', 'Rotation failed.', 400)
    return uok({ rotated: true, id, token: r.token, warning: 'New secret shown once — save it now; the old token is dead.' })
  }
  const r = updateShareToken(cred.cred.user.dbUserId, id, {
    label: body.label !== undefined ? String(body.label) : undefined,
    ttlMinutes: body.ttlMinutes !== undefined ? Number(body.ttlMinutes) : undefined,
  } as never)
  if (!r) return uerr('OPERATION_FAILED', 'Update failed.', 400)
  return uok({ id, updated: true, label: r.label ?? null, expiresAt: r.expiresAt ?? null })
}

/** DELETE /api/tokens/{id} — revoke instantly (the token dies everywhere). */
async function DELETE_handler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const { revokeShareToken } = await import('@/lib/data-store')
  const t = revokeShareToken(cred.cred.user.dbUserId, id)
  if (!t) return uerr('TOKEN_NOT_FOUND', `Token "${id}" not found.`, 404)
  return uok({ revoked: true, id, revokedAt: t.revokedAt ?? null })
}

export const GET = withAccount(GET_handler)
export const PATCH = withAccount(PATCH_handler)
export const DELETE = withAccount(DELETE_handler)
