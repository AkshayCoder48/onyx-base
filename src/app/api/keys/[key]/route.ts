import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, valueTooLarge, MAX_VALUE_BYTES, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/keys/{key}?collection= — read one key's value + metadata.
 *   Expired keys read as missing (lazy TTL). Returns the full record view.
 */
async function GET_handler(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const p = req.nextUrl.searchParams
  const { targetCollection } = await import('@/lib/unified-api')
  const { collection, err } = targetCollection(cred.cred, p.get('collection') ?? p.get('space'))
  if (err) return err

  const { getKey } = await import('@/lib/kv')
  const rec = await getKey(cred.cred.user, key, collection)
  if (!rec) return uerr('KEY_NOT_FOUND', `Key "${key}" not found in collection "${collection}" (or expired).`, 404)
  return uok({
    key: rec.key,
    value: rec.value,
    valueType: rec.valueType,
    collection: rec.collection,
    updatedAt: rec.updatedAt,
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt ?? null,
    tags: rec.tags ?? null,
    exists: true,
  })
}

/**
 * PUT /api/keys/{key} — full replace (upsert) of the key in `?collection=`.
 *   Body: { value, ttlMinutes?, tags? }. Any JSON value.
 */
async function PUT_handler(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const p = req.nextUrl.searchParams
  const { targetCollection } = await import('@/lib/unified-api')
  const { collection, err } = targetCollection(cred.cred, p.get('collection') ?? p.get('space'))
  if (err) return err
  const body = await jsonBody(req)
  if (body.value === undefined) return uerr('VALIDATION_ERROR', 'Field `value` is required.', 400)
  if (valueTooLarge(body.value)) {
    return uerr('PAYLOAD_TOO_LARGE', `Value exceeds the ${MAX_VALUE_BYTES}-byte limit. Store large data in files instead (POST /api/files).`, 413)
  }
  const { setKey } = await import('@/lib/kv')
  const r = await setKey(cred.cred.user, {
    key,
    collection,
    json: body.value,
    ttlMinutes: body.ttlMinutes !== undefined && body.ttlMinutes !== null ? Number(body.ttlMinutes) : undefined,
    tags: Array.isArray(body.tags) ? (body.tags as string[]) : null,
  })
  return uok({ key: r.key, value: r.value, valueType: r.valueType, collection: r.collection, updatedAt: r.updatedAt, createdAt: r.createdAt, expiresAt: r.expiresAt ?? null, durable: r.durable })
}

/**
 * PATCH /api/keys/{key} — partial update of a JSON object value.
 *   Body: { merge: {…}, ttlMinutes?, tags? } — shallow merge; or
 *   { setPath: "a.b", value: … } for a deep path update. Fails 404 if missing.
 */
async function PATCH_handler(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const p = req.nextUrl.searchParams
  const { targetCollection } = await import('@/lib/unified-api')
  const { collection, err } = targetCollection(cred.cred, p.get('collection') ?? p.get('space'))
  if (err) return err
  const body = await jsonBody(req)
  const { getKey, setKey } = await import('@/lib/kv')
  const rec = await getKey(cred.cred.user, key, collection)
  if (!rec) return uerr('KEY_NOT_FOUND', `Key "${key}" not found in collection "${collection}".`, 404)
  if (rec.valueType !== 'object' || typeof rec.value !== 'object' || rec.value === null || Array.isArray(rec.value)) {
    return uerr('VALIDATION_ERROR', 'PATCH merge is only for object values; use PUT for full replace.', 400)
  }
  let next: Record<string, unknown> = { ...(rec.value as Record<string, unknown>) }
  if (body.merge && typeof body.merge === 'object' && !Array.isArray(body.merge)) {
    next = { ...next, ...(body.merge as Record<string, unknown>) }
  } else if (body.setPath && typeof body.setPath === 'string') {
    const parts = String(body.setPath).split('.')
    let cur: Record<string, unknown> = next
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = cur[parts[i]]
      if (typeof seg !== 'object' || seg === null) cur[parts[i]] = {}
      cur = cur[parts[i]] as Record<string, unknown>
    }
    cur[parts[parts.length - 1]] = body.value
  } else {
    return uerr('VALIDATION_ERROR', 'Body needs `merge` (object) or `setPath`+`value` for partial updates.', 400)
  }
  if (valueTooLarge(next)) return uerr('PAYLOAD_TOO_LARGE', `Merged value exceeds the ${MAX_VALUE_BYTES}-byte limit.`, 413)
  const r = await setKey(cred.cred.user, {
    key,
    collection,
    json: next,
    ttlMinutes: body.ttlMinutes !== undefined && body.ttlMinutes !== null ? Number(body.ttlMinutes) : undefined,
    tags: body.tags !== undefined ? (Array.isArray(body.tags) ? (body.tags as string[]) : null) : (rec.tags ?? null),
  })
  return uok({ key: r.key, value: r.value, valueType: r.valueType, collection: r.collection, updatedAt: r.updatedAt, createdAt: r.createdAt, expiresAt: r.expiresAt ?? null, durable: r.durable, patched: true })
}

/** DELETE /api/keys/{key}?collection= — remove the key (durable in Telegram). */
async function DELETE_handler(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const p = req.nextUrl.searchParams
  const { targetCollection } = await import('@/lib/unified-api')
  const { collection, err } = targetCollection(cred.cred, p.get('collection') ?? p.get('space'))
  if (err) return err
  const { deleteKey } = await import('@/lib/kv')
  const r = await deleteKey(cred.cred.user, key, collection, 'unified-api')
  if (!r.removed) return uerr('KEY_NOT_FOUND', `Key "${key}" not found in collection "${collection}".`, 404)
  return uok({ deleted: true, key, collection, durable: r.durable })
}

/** HEAD /api/keys/{key}?collection= — existence check (204 exists, 404 missing). */
async function HEAD_handler(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const p = req.nextUrl.searchParams
  const { targetCollection } = await import('@/lib/unified-api')
  const { collection, err } = targetCollection(cred.cred, p.get('collection') ?? p.get('space'))
  if (err) return err
  const { getKey } = await import('@/lib/kv')
  const rec = await getKey(cred.cred.user, key, collection)
  return new Response(null, { status: rec ? 204 : 404, headers: { 'X-Key-Exists': String(Boolean(rec)) } })
}

export const GET = withAccount(GET_handler)
export const PUT = withAccount(PUT_handler)
export const PATCH = withAccount(PATCH_handler)
export const DELETE = withAccount(DELETE_handler)
export const HEAD = withAccount(HEAD_handler)
