import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Access Rules API (PRD §4 "Access Rules") ──────────────────────────────
 *
 *   - Public/private collections.
 *   - Read-only API keys.          (existing: key scopes, enforced everywhere)
 *   - Resource-specific permissions. (existing: share-token collection scope)
 *   - Per-key access policies.     (existing: key allowlists + scopes)
 *
 * This surface manages the COLLECTION ACCESS FLAG — the one piece the
 * engine lacked. Storage: one record per collection in `__access__`:
 *   acc:<collection> → { access: 'public' | 'private', updatedAt }
 *
 * Effect (enforced in resolveCredential's collection gate):
 *   - private (DEFAULT): only owner credentials with read — share tokens
 *     additionally need an explicit allowlist entry (existing behavior).
 *   - public: READ-only share tokens scoped to that collection may read it
 *     without an allowlist entry (public ≠ write, always).
 *
 * GET    /api/access                       — every collection's access rule.
 * GET    /api/access/{collection}          — one rule.
 * PUT    /api/access/{collection}          — set { access: 'public'|'private' }.
 * DELETE /api/access/{collection}          — remove the rule (collection → private default).
 */

const ACC_COLLECTION = '__access__'
const accKey = (collection: string) => `acc:${collection}`

async function readRule(user: import('@/lib/auth').AuthenticatedUser, collection: string): Promise<'public' | 'private'> {
  const { getKey } = await import('@/lib/kv')
  const r = await getKey(user, accKey(collection), ACC_COLLECTION)
  const v = (r?.value as { access?: string } | null)?.access
  return v === 'public' ? 'public' : 'private'
}

async function GET_handler(req: NextRequest, { params }: { params: Promise<{ collection?: string }> }) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { collection } = await params
  const { listKeys } = await import('@/lib/kv')
  const { listCollections } = await import('@/lib/data-store')

  if (collection) {
    const access = await readRule(cred.cred.user, collection)
    const { getKey } = await import('@/lib/kv')
    const rec = await getKey(cred.cred.user, accKey(collection), ACC_COLLECTION)
    return uok({ collection, access, updatedAt: rec?.updatedAt ?? null, note: 'private (default) = owner credentials only; public = read-only share tokens for this collection allowed.' })
  }

  // All collections + their effective access.
  // System collections (__*) are engine namespaces — never listed as
  // user-facing access rules (they stay private permanently).
  const cols = (listCollections(cred.cred.user.dbUserId) as Array<{ name: string; records?: number }>).filter((c) => !c.name.startsWith('__'))
  const rules = await listKeys(cred.cred.user, ACC_COLLECTION).catch(() => [])
  const map = new Map<string, string>()
  for (const r of rules) {
    if (!r.key.startsWith('acc:')) continue
    const v = (r.value as { access?: string }) ?? {}
    map.set(r.key.slice(4), v.access === 'public' ? 'public' : 'private')
  }
  return uok({
    rules: cols.map((c) => ({ collection: c.name, access: map.get(c.name) ?? 'private', records: c.records ?? 0 })),
    publicCount: Array.from(map.values()).filter((v) => v === 'public').length,
    note: 'Unlisted collections default to private. Read-only keys + per-key policies: /api/apikeys; resource-scoped tokens: /api/tokens.',
  })
}

async function PUT_handler(req: NextRequest, { params }: { params: Promise<{ collection?: string }> }) {
  const { collection } = await params
  if (!collection) return uerr('VALIDATION_ERROR', 'Collection name required.', 400)
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  if (body.access !== 'public' && body.access !== 'private') {
    return uerr('VALIDATION_ERROR', 'Field `access` must be "public" or "private".', 400)
  }
  const { setKey } = await import('@/lib/kv')
  const r = await setKey(cred.cred.user, { key: accKey(collection), collection: ACC_COLLECTION, json: { collection, access: body.access, updatedAt: new Date().toISOString() }, tags: ['access-rule'] })
  return uok({ collection, access: body.access, updated: true, durable: r.durable })
}

async function DELETE_handler(req: NextRequest, { params }: { params: Promise<{ collection?: string }> }) {
  const { collection } = await params
  if (!collection) return uerr('VALIDATION_ERROR', 'Collection name required.', 400)
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const { deleteKey } = await import('@/lib/kv')
  const r = await deleteKey(cred.cred.user, accKey(collection), ACC_COLLECTION)
  if (!r.removed) return uerr('RULE_NOT_FOUND', `No access rule for "${collection}" (already private by default).`, 404)
  return uok({ collection, access: 'private', reset: true, durable: r.durable })
}

export const GET = withAccount(GET_handler)
export const PUT = withAccount(PUT_handler)
export const DELETE = withAccount(DELETE_handler)
