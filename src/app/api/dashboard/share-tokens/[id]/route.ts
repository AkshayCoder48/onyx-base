import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail, getPublicOrigin } from '@/lib/auth'
import {
  findShareTokenById,
  updateShareToken,
  deleteShareTokenRecord,
  regenerateShareToken,
  publicShareTokenView,
  shareTokenStatus,
  resolveChatId,
  SHARE_TOKEN_PERMISSIONS,
  type ShareTokenPermissions,
} from '@/lib/data-store'
import { logAction } from '@/lib/kv'
import { sendEventMessage } from '@/lib/telegram'
import { fireWebhook } from '@/lib/db-features'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/dashboard/share-tokens/[id] — token metadata + usage.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { id } = await params

  const t = findShareTokenById(user.dbUserId, id)
  if (!t) return fail('Share token not found.', 404)
  return ok({
    shareToken: {
      ...publicShareTokenView(t, getPublicOrigin(req)),
      status: shareTokenStatus(t),
    },
  })
}

/**
 * PATCH /api/dashboard/share-tokens/[id] — edit a token:
 *   { "label"?: string, "permissions"?: {...}, "ttlMinutes"?: number,
 *     "rateLimitPerMin"?: number, "allowedOps"?: [...], "maxValueLength"?: number,
 *     "incrMin"?: number, "incrMax"?: number, "ipAllowlist"?: [...],
 *     "revoked"?: boolean }
 * Revocation is immediate (hash index updated, manifest re-sync scheduled).
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { id } = await params

  const body = await req.json().catch(() => ({}))
  const patch: Parameters<typeof updateShareToken>[2] = {}
  if (body.label !== undefined) patch.label = body.label === null ? null : String(body.label)
  if (body.permissions && typeof body.permissions === 'object') {
    const raw = body.permissions as Record<string, unknown>
    const parsed: ShareTokenPermissions = {}
    for (const p of SHARE_TOKEN_PERMISSIONS) {
      if (raw[p] === true) (parsed as Record<string, boolean>)[p] = true
    }
    if (Object.keys(parsed).length > 0) patch.permissions = parsed
  }
  if (body.ttlMinutes !== undefined) patch.ttlMinutes = Number(body.ttlMinutes) || null
  if (body.rateLimitPerMin !== undefined) patch.rateLimitPerMin = Number(body.rateLimitPerMin) || null
  if (Array.isArray(body.allowedOps) && body.allowedOps.length > 0) {
    const filtered = (body.allowedOps as string[]).filter(
      (o) => o === 'set' || o === 'incr' || o === 'append',
    ) as ('set' | 'incr' | 'append')[]
    if (filtered.length > 0) patch.allowedOps = filtered
  }
  if (body.maxValueLength !== undefined) patch.maxValueLength = Number(body.maxValueLength) || null
  if (body.incrMin !== undefined) patch.incrMin = body.incrMin === null ? null : Number(body.incrMin)
  if (body.incrMax !== undefined) patch.incrMax = body.incrMax === null ? null : Number(body.incrMax)
  if (body.ipAllowlist !== undefined) {
    patch.ipAllowlist = Array.isArray(body.ipAllowlist)
      ? (body.ipAllowlist as string[]).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
      : null
  }
  if (body.revoked !== undefined) patch.revoked = body.revoked === true

  const updated = updateShareToken(user.dbUserId, id, patch)
  if (!updated) return fail('Share token not found.', 404)

  await logAction(
    user,
    patch.revoked === true ? 'share.revoke' : 'share.update',
    updated.key || updated.collection,
    `edited: ${Object.keys(patch).join(',')}`,
    'dashboard',
  )
  if (patch.revoked === true) {
    fireWebhook(user, 'token.revoke', { id, label: updated.label })
    void sendEventMessage(
      {
        owner: user.userId,
        event: 'share.revoke',
        detail: `${updated.scope} · ${updated.collection}/${updated.key || '*'}`,
        source: 'dashboard',
        ts: Math.floor(Date.now() / 1000),
      },
      resolveChatId(user.dbUserId),
    )
  }
  return ok({
    shareToken: {
      ...publicShareTokenView(updated, getPublicOrigin(req)),
      status: shareTokenStatus(updated),
    },
  })
}

/**
 * DELETE /api/dashboard/share-tokens/[id] — hard-delete the record
 * (revocation-with-listing is PATCH {revoked:true}; this removes it entirely).
 */
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { id } = await params

  const removed = deleteShareTokenRecord(user.dbUserId, id)
  if (!removed) return fail('Share token not found.', 404)
  await logAction(user, 'share.delete', removed.key || removed.collection, 'hard delete', 'dashboard')
  fireWebhook(user, 'token.revoke', { id, label: removed.label, hardDeleted: true })
  return ok({ deleted: true, id: removed.id })
}

/**
 * POST /api/dashboard/share-tokens/[id] — ROTATE the secret: same record +
 * permissions, brand-new token string. Returns the plaintext ONCE.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { id } = await params

  const rotated = regenerateShareToken(user.dbUserId, id)
  if (!rotated) return fail('Share token not found.', 404)
  await logAction(user, 'share.regenerate', rotated.record.key || rotated.record.collection, 'secret rotated', 'dashboard')
  const origin = getPublicOrigin(req)
  return ok({
    shareToken: {
      ...publicShareTokenView(rotated.record, origin),
      status: shareTokenStatus(rotated.record),
    },
    token: rotated.token,
    readUrl: `${origin}/v1/share/${rotated.token}`,
    writeUrl: `${origin}/v1/write/${rotated.token}`,
  })
}
