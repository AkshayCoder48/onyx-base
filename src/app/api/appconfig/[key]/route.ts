import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, valueTooLarge, MAX_VALUE_BYTES } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/** GET /api/appconfig/{key} — read one config entry (feature flag / setting). */
async function GET_handler(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { getKey } = await import('@/lib/kv')
  const rec = await getKey(cred.cred.user, `cfg:${key}`, 'default')
  if (!rec) return uerr('CONFIG_NOT_FOUND', `Config "${key}" is not set.`, 404)
  const v = (typeof rec.value === 'object' && rec.value !== null && 'value' in (rec.value as Record<string, unknown>)
    ? (rec.value as { value: unknown; description?: string; updatedAt?: string })
    : { value: rec.value })
  return uok({ key, value: v.value, description: v.description ?? '', updatedAt: v.updatedAt ?? rec.updatedAt })
}

/** PUT /api/appconfig/{key} — set/replace { value, description? }. */
async function PUT_handler(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await (req.json().catch(() => ({}))) as Record<string, unknown>
  if (body.value === undefined) return uerr('VALIDATION_ERROR', 'Field `value` is required.', 400)
  if (valueTooLarge(body.value)) return uerr('PAYLOAD_TOO_LARGE', `Value exceeds the ${MAX_VALUE_BYTES}-byte limit.`, 413)
  const { setKey } = await import('@/lib/kv')
  const r = await setKey(cred.cred.user, {
    key: `cfg:${key}`,
    collection: 'default',
    json: { value: body.value, description: body.description !== undefined ? String(body.description) : '', updatedAt: new Date().toISOString() },
  })
  return uok({ key, value: body.value, updatedAt: r.updatedAt, durable: r.durable }, 201)
}

/** DELETE /api/appconfig/{key} — remove the config entry. */
async function DELETE_handler(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const { deleteKey } = await import('@/lib/kv')
  const r = await deleteKey(cred.cred.user, `cfg:${key}`, 'default', 'unified-appconfig')
  if (!r.removed) return uerr('CONFIG_NOT_FOUND', `Config "${key}" is not set.`, 404)
  return uok({ deleted: true, key })
}

export const GET = withAccount(GET_handler)
export const PUT = withAccount(PUT_handler)
export const DELETE = withAccount(DELETE_handler)
