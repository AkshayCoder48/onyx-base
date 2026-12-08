import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody, valueTooLarge, MAX_VALUE_BYTES } from '@/lib/unified-api'
import scanCodeForSecrets from '@/lib/functions-guard'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * Per-function routes (catch-all so GET /api/functions/{name}/export and
 * POST /api/functions/{name}/run live here without extra nesting):
 *
 * GET    /api/functions/{name}        — the function incl. code + version history.
 * PUT    /api/functions/{name}        — save a NEW VERSION { code, description? }
 *                                       (previous version archived under fn:<name>#v<N>).
 * PATCH  /api/functions/{name}       — update metadata { description?, permission?, params? }.
 * DELETE /api/functions/{name}       — delete the function + all archived versions.
 * GET    /api/functions/{name}/export — the function as a portable JSON document.
 * POST   /api/functions/{name}/run   — PRD: functions run CLIENT-SIDE. Returns the
 *                                       definition + ready JS/Python invocation
 *                                       snippets; there is no server execution by design.
 */

const FN_COLLECTION = 'functions'
const fnKey = (name: string) => `fn:${name}`
const versionKey = (name: string, v: number) => `fn:${name}#v${v}`

interface FnDoc {
  name: string
  code: string
  version: number
  description?: string | null
  params?: unknown[]
  permission?: string
  template?: string | null
  createdAt?: string
  [k: string]: unknown
}

async function loadFn(userId: import('@/lib/auth').AuthenticatedUser, name: string): Promise<FnDoc | null> {
  const { getKey } = await import('@/lib/kv')
  const r = await getKey(userId, fnKey(name), FN_COLLECTION)
  return r ? (r.value as FnDoc) : null
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) {
  const { segments } = await params
  const [name, action] = segments ?? []
  if (!name) return uerr('VALIDATION_ERROR', 'Function name required.', 400)
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res

  const fn = await loadFn(cred.cred.user, name)
  if (!fn) return uerr('FUNCTION_NOT_FOUND', `Function "${name}" not found.`, 404)

  if (action === 'export') {
    return uok({ function: fn, exportedAt: new Date().toISOString() })
  }
  if (action) return uerr('VALIDATION_ERROR', `Unknown action "${action}".`, 400)

  // Version history: fn:<name>#v1..N-1 kept on every PUT.
  const { listKeys } = await import('@/lib/kv')
  const all = await listKeys(cred.cred.user, FN_COLLECTION)
  const history = all
    .filter((i) => i.key.startsWith(`${fnKey(name)}#v`))
    .map((i) => ({ version: Number(i.key.split('#v')[1] ?? 0), updatedAt: i.updatedAt }))
    .sort((a, b) => b.version - a.version)
  return uok({ function: fn, history, current: fn.version })
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) {
  const { segments } = await params
  const [name, action] = segments ?? []
  if (!name || action !== 'run') return uerr('VALIDATION_ERROR', 'Only POST /api/functions/{name}/run is POSTable (create → POST /api/functions).', 400)
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res

  const fn = await loadFn(cred.cred.user, name)
  if (!fn) return uerr('FUNCTION_NOT_FOUND', `Function "${name}" not found.`, 404)

  // PRD §4 Functions: "Execute functions directly inside the user's
  // browser." This endpoint returns the definition + invocation snippets;
  // execution is client-side by design (zero server compute).
  const js = `const ob = new OnyxBase(YOUR_API_KEY)\nconst fn = await ob.functions.get('${name}')\nconst result = await fn.run({ a: 1 })`
  const py = `ob = OnyxBase(YOUR_API_KEY)\nfn = await ob.functions.get('${name}')\nresult = await fn.run({'a': 1})`
  return uok({
    note: 'Functions execute CLIENT-SIDE by design — this endpoint returns the definition, never a server-side result.',
    function: fn,
    invocation: { javascript: js, python: py },
  })
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) {
  const { segments } = await params
  const [name] = segments ?? []
  if (!name) return uerr('VALIDATION_ERROR', 'Function name required.', 400)
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const code = String(body.code ?? '').trim()
  if (!code) return uerr('VALIDATION_ERROR', 'Field `code` is required.', 400)
  if (code.length > 100_000) return uerr('PAYLOAD_TOO_LARGE', 'Function code exceeds the 100k-character limit.', 413)

  const secret = scanCodeForSecrets(code)
  if (secret) return uerr('SECRET_IN_FUNCTION_CODE', secret, 422)

  const fn = await loadFn(cred.cred.user, name)
  if (!fn) return uerr('FUNCTION_NOT_FOUND', `Function "${name}" not found.`, 404)

  const { setKey } = await import('@/lib/kv')
  // Archive the current version, then bump.
  const archived = { ...fn, archivedAt: new Date().toISOString() }
  await setKey(cred.cred.user, { key: versionKey(name, fn.version), collection: FN_COLLECTION, json: archived, tags: ['function', 'archived'] })
  const next: FnDoc = {
    ...fn,
    code,
    version: fn.version + 1,
    description: body.description !== undefined ? String(body.description).slice(0, 500) : fn.description,
    updatedAt: new Date().toISOString(),
  }
  if (valueTooLarge(next)) return uerr('PAYLOAD_TOO_LARGE', `Function exceeds the ${MAX_VALUE_BYTES}-byte limit.`, 413)
  const r = await setKey(cred.cred.user, { key: fnKey(name), collection: FN_COLLECTION, json: next, tags: ['function'] })
  return uok({ function: { name, version: next.version, updatedAt: next.updatedAt }, previousVersion: fn.version, durable: r.durable })
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) {
  const { segments } = await params
  const [name] = segments ?? []
  if (!name) return uerr('VALIDATION_ERROR', 'Function name required.', 400)
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const fn = await loadFn(cred.cred.user, name)
  if (!fn) return uerr('FUNCTION_NOT_FOUND', `Function "${name}" not found.`, 404)
  if (body.description !== undefined) fn.description = String(body.description).slice(0, 500)
  if (body.permission !== undefined) fn.permission = body.permission === 'public' ? 'public' : 'private'
  if (Array.isArray(body.params)) fn.params = body.params
  if (valueTooLarge(fn)) return uerr('PAYLOAD_TOO_LARGE', `Function exceeds the ${MAX_VALUE_BYTES}-byte limit.`, 413)
  const { setKey } = await import('@/lib/kv')
  const r = await setKey(cred.cred.user, { key: fnKey(name), collection: FN_COLLECTION, json: fn, tags: ['function'] })
  return uok({ function: { name, version: fn.version, description: fn.description, permission: fn.permission }, updated: true, durable: r.durable })
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) {
  const { segments } = await params
  const [name] = segments ?? []
  if (!name) return uerr('VALIDATION_ERROR', 'Function name required.', 400)
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const { deleteKey, listKeys } = await import('@/lib/kv')
  const removed = await deleteKey(cred.cred.user, fnKey(name), FN_COLLECTION)
  if (!removed.removed) return uerr('FUNCTION_NOT_FOUND', `Function "${name}" not found.`, 404)
  // Also sweep the archived versions.
  const all = await listKeys(cred.cred.user, FN_COLLECTION)
  let versions = 0
  for (const i of all) {
    if (i.key.startsWith(`${fnKey(name)}#v`)) {
      await deleteKey(cred.cred.user, i.key, FN_COLLECTION)
      versions++
    }
  }
  return uok({ deleted: true, name, versionsRemoved: versions, durable: removed.durable })
}
