import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Spaces (PRD §4.1) ───────────────────────────────────────────────────────
 *
 * A "space" is the account's named workspace. OnyxBase's engine keeps each
 * account's data separate; a space maps 1:1 onto a *prefix namespace of
 * collections* so API-created spaces are immediately visible in the
 * dashboard's Collections view (PRD §12: same underlying data).
 *
 * GET /api/spaces — list spaces (collections grouped by space prefix) +
 * per-space record counts. `?flat=1` lists every collection instead.
 *
 * POST /api/spaces — create a space { name, description? }.
 *   Materializes as a `<name>` collection (plus `space:<name>` descriptor
 *   record holding description + settings) so it shows up in the dashboard
 *   instantly. Rename = PATCH; delete = DELETE (removes the collections).
 */
async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const flat = req.nextUrl.searchParams.get('flat') === '1'
  const { listCollections } = await import('@/lib/data-store')
  const cols = listCollections(cred.cred.user.dbUserId)
  if (flat) {
    return uok({ collections: cols.map((c) => ({ ...c, isSystem: false })), count: cols.length })
  }
  // Group collections into spaces: 'default' + unprefixed = the default
  // space; 'app__*' style prefixes group by prefix before '__'.
  const spaces = new Map<string, { id: string; name: string; collections: number; records: number; description: string | null }>()
  const ensure = (name: string) => {
    if (!spaces.has(name)) spaces.set(name, { id: name, name, collections: 0, records: 0, description: null })
    return spaces.get(name)!
  }
  // A space prefix is `X__Y` where BOTH halves are non-empty. System
  // collections like `__history__` (empty first half) fold into `default`
  // — an empty-name "space" must never appear in the list.
  const SYSTEM_PREFIXES = new Set(['__history__', '__webhooks__', '__webhook_log__', '__backups__', '__share_links__'])
  for (const c of cols) {
    const halves = c.name.split('__')
    const space = halves.length === 2 && halves[0] && halves[1] && !SYSTEM_PREFIXES.has(c.name) && !halves[0].startsWith('__') ? halves[0] : 'default'
    const s = ensure(space)
    s.collections++
    s.records += c.records
  }
  // Descriptors (POST /api/spaces stores description at space:<name>).
  const { findRecord } = await import('@/lib/data-store')
  for (const s of spaces.values()) {
    if (s.name === 'default') continue
    const desc = findRecord(cred.cred.user.dbUserId, 'default', `space:${s.name}`)
    if (desc) {
      try { s.description = (JSON.parse(desc.value) as { description?: string }).description ?? null } catch { /* ignore */ }
    }
  }
  // A space created via POST /api/spaces exists as BOTH its own collection
  // AND a descriptor — make sure every DESCRIBED space is listed even when
  // it has no <space>__children yet (the space's own collection counts).
  for (const c of cols) {
    const desc = findRecord(cred.cred.user.dbUserId, 'default', `space:${c.name}`)
    if (!desc || spaces.has(c.name) || c.name === 'default') continue
    const existing = cols.find((x) => x.name === c.name)!
    const s = ensure(c.name)
    s.collections++
    s.records += existing.records
  }
  return uok({ spaces: Array.from(spaces.values()), count: spaces.size })
}

/** POST /api/spaces — create { name, description? }. */
async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const name = String(body.name ?? '').trim()
  if (!/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(name)) {
    return uerr('VALIDATION_ERROR', 'Field `name` must be 1-64 chars, starts with letter/underscore, [a-zA-Z0-9_-].', 400)
  }
  const { createCollectionName, findRecord } = await import('@/lib/data-store')
  const { setKey } = await import('@/lib/kv')
  // Materialize: the space's own collection + descriptor record.
  const c = createCollectionName(cred.cred.user.dbUserId, name)
  if ('error' in (c as { error?: string })) return uerr('VALIDATION_ERROR', String((c as { error?: string }).error), 400)
  const desc = await setKey(cred.cred.user, {
    key: `space:${name}`,
    collection: 'default',
    json: { description: String(body.description ?? ''), createdAt: new Date().toISOString(), type: 'space' },
  })
  return uok({ id: name, name, description: String(body.description ?? ''), createdAt: desc.createdAt, durable: desc.durable, note: 'Space created and visible in the dashboard immediately.' }, 201)
}

/**
 * Spaces are namespaces; sub-resources live under /api/collections with the
 * '<space>__<collection>' naming convention. Use GET /api/spaces to see them.
 */

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
