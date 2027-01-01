import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import {
  uok, uerr, resolveCredential, checkCollectionAllowed,
  valueTooLarge, MAX_VALUE_BYTES, jsonBody,
} from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── OnyxBase unified developer API ──────────────────────────────────────────
 *
 * Flat /api/* namespace (PRD "Unified API Architecture"). Auth on every
 * route: API key OR share token, both as `Authorization: Bearer …`.
 *
 * POST /api/keys — set (upsert) a key.
 *   Body: { key, value, collection?, space?, ttlMinutes?, tags?, mode? }
 *   `mode`: 'set' (default) | 'add' (fail if exists) | 'update' (fail if
 *   missing) | 'upsert' (alias of set).
 *   TTL: `ttlMinutes` sets expiry (lazy on read + swept in background).
 *   Values: any JSON — string, number, boolean, array, object (auto-typed).
 *   Returns: the stored record view { key, value, valueType, collection,
 *   updatedAt, createdAt, expiresAt, durable }.
 */
/**
 * POST /api/keys — set (upsert) a key. Errors are ALSO recorded in the
 * account's Error Explorer log (/api/errors, PRD §3) via wrapWithErrors.
 */
const POST_RAW = async (req: NextRequest) => {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)

  const key = String(body.key ?? '').trim()
  if (!key) return uerr('VALIDATION_ERROR', 'Field `key` is required.', 400)
  if (key.length > 512) return uerr('VALIDATION_ERROR', 'Key is too long (max 512 chars).', 400)

  const { collection, err } = (await import('@/lib/unified-api')).targetCollection(cred.cred, body.collection as string | undefined ?? (body.space as string | undefined))
  if (err) return err

  if (body.value === undefined) return uerr('VALIDATION_ERROR', 'Field `value` is required.', 400)
  if (valueTooLarge(body.value)) {
    return uerr('PAYLOAD_TOO_LARGE', `Value exceeds the ${MAX_VALUE_BYTES}-byte limit. Store large data in files instead (POST /api/files).`, 413)
  }

  // Share tokens with allowed-ops restrictions: 'set' only, no 'incr'.
  if (cred.cred.kind === 'share-token' && cred.cred.shareToken?.allowedOps && !cred.cred.shareToken.allowedOps.includes('set')) {
    return uerr('PERMISSION_DENIED', 'This token is restricted and does not allow set operations.', 403)
  }

  const mode = String(body.mode ?? 'set')
  if (!['set', 'add', 'update', 'upsert'].includes(mode)) {
    return uerr('VALIDATION_ERROR', 'Field `mode` must be set | add | update | upsert.', 400)
  }

  const { setKey, getKey } = await import('@/lib/kv')
  const existing = await getKey(cred.cred.user, key, collection)

  if (mode === 'add' && existing) return uerr('KEY_EXISTS', `Key "${key}" already exists in collection "${collection}".`, 409)
  if (mode === 'update' && !existing) return uerr('KEY_NOT_FOUND', `Key "${key}" does not exist in collection "${collection}".`, 404)

  const result = await setKey(cred.cred.user, {
    key,
    collection,
    json: body.value,
    ttlMinutes: body.ttlMinutes !== undefined && body.ttlMinutes !== null ? Number(body.ttlMinutes) : (body.ttl !== undefined ? Number(body.ttl) : undefined),
    tags: Array.isArray(body.tags) ? (body.tags as string[]) : null,
  })
  return uok({
    key: result.key,
    value: result.value,
    valueType: result.valueType,
    collection: result.collection,
    updatedAt: result.updatedAt,
    createdAt: result.createdAt,
    expiresAt: result.expiresAt ?? null,
    tags: result.tags ?? null,
    durable: result.durable,
    mode,
    created: mode === 'add' || !existing,
  }, 201)
}

/**
 * GET /api/keys?collection=&prefix=&limit=&offset= — list keys with views.
 *   `prefix=` filters key names; limit capped at 500; returns { items, count }.
 */
async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const p = req.nextUrl.searchParams
  const { targetCollection } = await import('@/lib/unified-api')
  const { collection, err } = targetCollection(cred.cred, p.get('collection') ?? p.get('space'))
  if (err) return err

  const { listKeysRaw } = await import('@/lib/kv')
  // PERF: raw listing — filter/paginate on strings, JSON.parse ONLY the
  // returned page (the old path parsed every value in the collection to
  // return one 100-row page).
  let items = await listKeysRaw(cred.cred.user, collection)
  const prefix = p.get('prefix') ?? ''
  if (prefix) items = items.filter((i) => i.key.startsWith(prefix))

  const limit = Math.min(Math.max(Number(p.get('limit') ?? 100), 1), 500)
  const offset = Math.max(Number(p.get('offset') ?? 0), 0)
  const total = items.length
  const page = items.slice(offset, offset + limit)
  const itemsView = page.map((r) => {
    let parsed: unknown = r.value
    if (r.valueRef?.fileId) parsed = `[large value — ${r.valueRef.bytes} bytes, fetch via GET]`
    else {
      try {
        parsed = JSON.parse(r.value)
      } catch {
        /* keep raw */
      }
    }
    return {
      key: r.key,
      value: parsed,
      valueType: r.valueType,
      collection: r.collection,
      updatedAt: r.updatedAt,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt ?? null,
      tags: r.tags ?? null,
    }
  })

  return uok({ items: itemsView, count: total, limit, offset, collection })
}

/** DELETE /api/keys?collection=&key= — delete via query (alternative to /api/keys/{key}). */
async function DELETE_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const p = req.nextUrl.searchParams
  const key = p.get('key') ?? ''
  if (!key) return uerr('VALIDATION_ERROR', 'Query parameter `key` is required.', 400)
  const { targetCollection } = await import('@/lib/unified-api')
  const { collection, err } = targetCollection(cred.cred, p.get('collection') ?? p.get('space'))
  if (err) return err
  const { deleteKey } = await import('@/lib/kv')
  const r = await deleteKey(cred.cred.user, key, collection, 'unified-api')
  if (!r.removed) return uerr('KEY_NOT_FOUND', `Key "${key}" not found in collection "${collection}".`, 404)
  return uok({ deleted: true, key, collection, durable: r.durable })
}

/** Wrap a route handler so every error envelope it returns is also recorded
 *  in the Error Explorer (durable, queryable by request ID). */
async function wrapWithErrors(req: NextRequest, fn: (r: NextRequest) => Promise<Response>): Promise<Response> {
  const res = await fn(req)
  if (res.status >= 400) {
    try {
      const body = await res.clone().json().catch(() => null) as { error?: { code?: string; message?: string }; meta?: { requestId?: string } } | null
      if (body?.error?.code) {
        const { authenticate } = await import('@/lib/auth')
        const authHeader = req.headers.get('authorization') ?? ''
        const user = authHeader.startsWith('Bearer ') ? await authenticate(authHeader).catch(() => null) : null
        if (user) {
          const { recordError } = await import('@/lib/error-log')
          const url = new URL(req.url)
          recordError(user, {
            requestId: String(body.meta?.requestId ?? ''),
            code: String(body.error.code),
            message: String(body.error.message ?? ''),
            status: res.status,
            method: req.method,
            path: url.pathname + url.search,
            at: new Date().toISOString(),
          }).catch(() => {})
        }
      }
    } catch { /* recording is best-effort */ }
  }
  return res
}

async function POST_handler(req: NextRequest) { return wrapWithErrors(req, POST_RAW) }

export const GET = withAccount(GET_handler)
export const DELETE = withAccount(DELETE_handler)
export const POST = withAccount(POST_handler)
