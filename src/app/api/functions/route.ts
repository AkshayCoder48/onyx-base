import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody, valueTooLarge, MAX_VALUE_BYTES } from '@/lib/unified-api'
import scanCodeForSecrets from '@/lib/functions-guard'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Functions API (PRD §4 "Functions" + §7 priority 5) ────────────────────
 *
 * A CLIENT-SIDE function ecosystem: function definitions are stored in
 * OnyxBase (like any other record) and EXECUTED IN THE USER'S BROWSER via
 * the frontend SDK. No serverless compute is consumed at call time — this
 * is the "no paid execution infrastructure" promise.
 *
 * Storage model: one record per function in the `functions` collection,
 * key `fn:<name>`:
 *   { name, description, version, code, params: [{name, optional, default}],
 *     permission: 'public' | 'private', template, createdAt, updatedAt }
 *
 * SECURITY (PRD): functions run client-side, so SENSITIVE SECRETS MUST
 * NEVER BE EXPOSED. The API refuses to store anything that looks like a
 * credential pattern in code (bot tokens, Bearer keys), and the docs say
 * it plainly. Secrets belong in the Vault, which browser functions can
 * never read.
 *
 * GET    /api/functions            — list (metadata only; code via detail).
 * POST   /api/functions            — create { name, code, description?, params? }.
 * GET    /api/functions/{name}     — one function (code included) + version history count.
 * PUT    /api/functions/{name}      — save a NEW VERSION { code, description? } (old version kept).
 * PATCH  /api/functions/{name}     — update metadata { description?, permission? }.
 * POST   /api/functions/{name}/run — dry-run note: returns the function's code + a
 *                                     client-side invocation snippet (JS + Python),
 *                                     NOT a server execution (PRD: browser-side).
 * GET    /api/functions/templates   — starter templates (PRD: function templates).
 * POST   /api/functions/import      — import { name, code, description? } (bulk via array).
 * GET    /api/functions/{name}/export — export one function as JSON.
 * DELETE /api/functions/{name}      — delete the function (all versions).
 */

const FN_COLLECTION = 'functions'
const fnKey = (name: string) => `fn:${name}`

function validateFnName(name: unknown): { ok: true; name: string } | { ok: false; error: string } {
  const n = String(name ?? '').trim()
  if (!n) return { ok: false, error: 'Field `name` is required.' }
  if (n.length > 64) return { ok: false, error: 'Function name exceeds 64 characters.' }
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(n)) return { ok: false, error: 'Function name must start with a letter and contain only letters, digits, `_` and `-`.' }
  return { ok: true, name: n }
}

/** Function metadata shape (code deliberately excluded in list views). */
interface FnMeta {
  name: string
  description: string | null
  version: number
  params: Array<{ name: string; optional: boolean; default?: unknown }>
  permission: 'public' | 'private'
  template: string | null
  createdAt: string
  updatedAt: string
}

function toMeta(rec: { value: unknown; updatedAt: string; createdAt: string; key: string }): FnMeta {
  const v = (rec.value ?? {}) as Record<string, unknown>
  return {
    name: String(v.name ?? rec.key.slice(3)),
    description: (v.description as string) ?? null,
    version: Number(v.version ?? 1),
    params: Array.isArray(v.params) ? (v.params as FnMeta['params']) : [],
    permission: (v.permission as 'public' | 'private') ?? 'private',
    template: (v.template as string) ?? null,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  }
}

export async function GET(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listKeys } = await import('@/lib/kv')
  const items = await listKeys(cred.cred.user, FN_COLLECTION)
  const fns = items.filter((i) => i.key.startsWith('fn:')).map(toMeta)
  return uok({ functions: fns, count: fns.length })
}

export async function POST(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const nameR = validateFnName(body.name)
  if (!nameR.ok) return uerr('VALIDATION_ERROR', nameR.error, 400)
  const code = String(body.code ?? '').trim()
  if (!code) return uerr('VALIDATION_ERROR', 'Field `code` is required.', 400)
  if (code.length > 100_000) return uerr('PAYLOAD_TOO_LARGE', 'Function code exceeds the 100k-character limit.', 413)
  const secret = scanCodeForSecrets(code)
  if (secret) return uerr('SECRET_IN_FUNCTION_CODE', secret, 422)

  const { getKey, setKey } = await import('@/lib/kv')
  const existing = await getKey(cred.cred.user, fnKey(nameR.name), FN_COLLECTION)
  if (existing) return uerr('FUNCTION_EXISTS', `Function "${nameR.name}" already exists — PUT a new version instead.`, 409)

  const value = {
    name: nameR.name,
    description: body.description ? String(body.description).slice(0, 500) : null,
    version: 1,
    params: Array.isArray(body.params) ? body.params : [],
    permission: body.permission === 'public' ? 'public' : 'private',
    template: body.template ? String(body.template) : null,
    code,
    createdAt: new Date().toISOString(),
  }
  if (valueTooLarge(value)) return uerr('PAYLOAD_TOO_LARGE', `Function exceeds the ${MAX_VALUE_BYTES}-byte limit.`, 413)
  const r = await setKey(cred.cred.user, { key: fnKey(nameR.name), collection: FN_COLLECTION, json: value, tags: ['function'] })
  return uok({ function: { name: nameR.name, version: 1, createdAt: r.createdAt }, durable: r.durable }, 201)
}
