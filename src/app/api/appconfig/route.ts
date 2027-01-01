import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody, valueTooLarge, MAX_VALUE_BYTES } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Application configuration (PRD §5.8) ─────────────────────────────────
 *
 * Feature flags + app settings stored under the `cfg:` key prefix of the
 * account's default collection — private, permission-controlled, and
 * versioned (updatedAt + previous versions via the engine's history).
 *
 * GET /api/appconfig — list all config entries.
 * POST /api/appconfig — set { key, value, description? } (upsert).
 * GET/PUT/DELETE /api/appconfig/{key} — read / replace / remove one.
 */
async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listKeysRaw } = await import('@/lib/kv')
  // PERF: raw listing — parse only cfg: rows (the old path parsed the whole
  // default collection to serve a config page).
  const items = (await listKeysRaw(cred.cred.user, 'default')).filter((i) => i.key.startsWith('cfg:'))
  return uok({
    entries: items.map((i) => {
      let v: unknown
      try { v = JSON.parse(i.value) } catch { v = i.value }
      return { key: i.key.slice(4), value: v, updatedAt: i.updatedAt }
    }),
    count: items.length,
  })
}

async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const key = String(body.key ?? '').trim()
  if (!key) return uerr('VALIDATION_ERROR', 'Field `key` is required.', 400)
  if (key.length > 128) return uerr('VALIDATION_ERROR', 'Config key too long (max 128).', 400)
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

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
