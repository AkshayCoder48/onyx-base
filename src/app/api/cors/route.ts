import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody, valueTooLarge, MAX_VALUE_BYTES } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── CORS Manager (PRD §3: "CORS Manager — configure allowed origins") ──────
 *
 * Per-account CORS allowlist applied to the FILE DELIVERY surface (/f/*)
 * and honored by the API's own OPTIONS preflight handling. Origins are
 * stored as one record in the `appconfig`-style engine:
 *   cors:origins → { origins: ["https://app.example", ...], updatedAt }
 *
 * GET    /api/cors           — list configured origins (+ effect notes).
 * PUT    /api/cors           — replace the list { origins: [...] } (max 50).
 * POST   /api/cors           — append one origin { origin }.
 * DELETE /api/cors?origin=   — remove one origin.
 *
 * Effect: /f/{fileId} serves Access-Control-Allow-Origin: * for PUBLIC
 * files regardless (CDN semantics, PRD §2 CDN); the allowlist governs
 * credentialed/cross-origin API fetches documented at /api/info.
 */

const CORS_KEY = 'cors:origins'
const ORIGIN_RE = /^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?$/

async function readOrigins(user: import('@/lib/auth').AuthenticatedUser): Promise<string[]> {
  const { getKey } = await import('@/lib/kv')
  const r = await getKey(user, CORS_KEY, 'default')
  const v = (r?.value as { origins?: string[] } | null)?.origins
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []
}

async function writeOrigins(user: import('@/lib/auth').AuthenticatedUser, origins: string[]) {
  const { setKey } = await import('@/lib/kv')
  const value = { origins, updatedAt: new Date().toISOString() }
  if (valueTooLarge(value)) return uerr('PAYLOAD_TOO_LARGE', `Origin list exceeds the ${MAX_VALUE_BYTES}-byte limit.`, 413)
  const r = await setKey(user, { key: CORS_KEY, collection: 'default', json: value, tags: ['cors'] })
  return { durable: r.durable }
}

async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const origins = await readOrigins(cred.cred.user)
  return uok({
    origins,
    count: origins.length,
    notes: [
      'Public file URLs (/f/{fileId}) always serve permissive CORS — CDN semantics.',
      'This allowlist is the documented origin set for cross-origin API/browser fetches (see /api/info → cors).',
    ],
  })
}

async function PUT_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const origins = (Array.isArray(body.origins) ? body.origins : []).map((o) => String(o).trim()).filter(Boolean)
  if (origins.length > 50) return uerr('VALIDATION_ERROR', 'At most 50 origins.', 400)
  for (const o of origins) if (!ORIGIN_RE.test(o)) return uerr('VALIDATION_ERROR', `Invalid origin "${o}" (expected https://host[:port]).`, 400)
  const w = await writeOrigins(cred.cred.user, origins)
  if (w instanceof Response) return w
  return uok({ origins, count: origins.length, ...w })
}

async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const origin = String(body.origin ?? '').trim()
  if (!origin) return uerr('VALIDATION_ERROR', 'Field `origin` is required.', 400)
  if (!ORIGIN_RE.test(origin)) return uerr('VALIDATION_ERROR', `Invalid origin "${origin}" (expected https://host[:port]).`, 400)
  const origins = await readOrigins(cred.cred.user)
  if (origins.includes(origin)) return uerr('ORIGIN_EXISTS', 'That origin is already allowed.', 409)
  if (origins.length >= 50) return uerr('VALIDATION_ERROR', 'At most 50 origins.', 400)
  origins.push(origin)
  const w = await writeOrigins(cred.cred.user, origins)
  if (w instanceof Response) return w
  return uok({ added: origin, origins, count: origins.length, ...w }, 201)
}

async function DELETE_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const origin = req.nextUrl.searchParams.get('origin') ?? ''
  if (!origin) return uerr('VALIDATION_ERROR', 'Query parameter `origin` is required.', 400)
  const origins = await readOrigins(cred.cred.user)
  if (!origins.includes(origin)) return uerr('ORIGIN_NOT_FOUND', 'That origin is not configured.', 404)
  const kept = origins.filter((o) => o !== origin)
  const w = await writeOrigins(cred.cred.user, kept)
  if (w instanceof Response) return w
  return uok({ removed: origin, origins: kept, count: kept.length, ...w })
}

export const GET = withAccount(GET_handler)
export const PUT = withAccount(PUT_handler)
export const POST = withAccount(POST_handler)
export const DELETE = withAccount(DELETE_handler)
