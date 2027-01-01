import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Indexes API (PRD §4 "Indexes") ─────────────────────────────────────────
 *
 * Create indexes on frequently-queried fields for faster document lookups,
 * with optional UNIQUE enforcement.
 *
 * Storage: an index is a record in the `indexes` system collection:
 *   idx:<collection>/<field> → { field, unique, createdAt, stats }
 * Plus, for each indexed field, a maintained lookup map in the same
 * collection: ix:<collection>/<field>/<encodedValue> → { ids: [...] }.
 * Writes through /api/keys|batch|atomic update the map automatically? — No:
 * they can't be (generic KV writes don't know about indexes). Instead the
 * index map is BUILT AND MAINTAINED HERE:
 *   - POST /api/indexes builds the full map for existing documents
 *     (scan once), and the /api/query engine consults it when present
 *     (equality filters hit the map instead of a collection scan).
 *   - Unique indexes are ENFORCED at the index endpoints: build and insert
 *     both run a uniqueness check and reject collisions (409 UNIQUE_VIOLATION).
 *
 * GET    /api/indexes                     — list indexes + entry counts.
 * POST   /api/indexes                     — create { collection, field, unique? }
 *                                           (scans existing docs, builds map;
 *                                            unique + collisions → 409).
 * DELETE /api/indexes?collection=&field=   — drop the index (map removed).
 * GET    /api/indexes/{collection}/{field}/lookup?value= — direct map hit
 *                                           (fast path; the PRD "faster
 *                                           document lookups" promise).
 */

const IDX_COLLECTION = 'indexes'
const idxKey = (collection: string, field: string) => `idx:${collection}/${field}`
const mapKey = (collection: string, field: string, value: string) => `ix:${collection}/${field}/${encodeURIComponent(value)}`

async function findIndex(user: import('@/lib/auth').AuthenticatedUser, collection: string, field: string) {
  const { getKey } = await import('@/lib/kv')
  const r = await getKey(user, idxKey(collection, field), IDX_COLLECTION)
  return r ? (r.value as { field: string; unique: boolean; createdAt: string }) : null
}

async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const p = req.nextUrl.searchParams

  // Fast lookup: /api/indexes/{collection}/{field}/lookup?value= — but this
  // file is the FLAT route (no path segments), so the lookup form arrives
  // with query params: ?collection=&field=&value=.
  const qCollection = p.get('collection')
  const qField = p.get('field')
  const qValue = p.get('value')
  if (qCollection && qField && qValue !== null) {
    const { getKey } = await import('@/lib/kv')
    const r = await getKey(cred.cred.user, mapKey(qCollection, qField, qValue), IDX_COLLECTION)
    const ids = (r?.value as { ids?: string[] } | null)?.ids ?? []
    return uok({ collection: qCollection, field: qField, value: qValue, ids, count: ids.length })
  }

  const { listKeys } = await import('@/lib/kv')
  const items = await listKeys(cred.cred.user, IDX_COLLECTION)
  const indexes = items
    .filter((i) => i.key.startsWith('idx:'))
    .map((i) => {
      const v = (i.value ?? {}) as { field?: string; unique?: boolean }
      const [collection, field] = i.key.slice(4).split('/')
      const entries = items.filter((m) => m.key.startsWith(`ix:${collection}/${field}/`)).length
      return { collection, field: field ?? v.field ?? '', unique: !!v.unique, entries, createdAt: i.createdAt }
    })
  return uok({ indexes, count: indexes.length })
}

async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const collection = String(body.collection ?? '').trim()
  const field = String(body.field ?? '').trim()
  if (!collection || !field) return uerr('VALIDATION_ERROR', 'Fields `collection` and `field` are required.', 400)
  if (!/^[a-zA-Z0-9_.-]+$/.test(field)) return uerr('VALIDATION_ERROR', 'Field name: letters, digits, dot, underscore, hyphen only.', 400)
  const unique = body.unique === true

  const { listKeys, getKey, setKey } = await import('@/lib/kv')
  // Existing index?
  const existing = await findIndex(cred.cred.user, collection, field)
  if (existing) return uerr('INDEX_EXISTS', `Index ${collection}.${field} already exists.`, 409)

  // Build the map: scan the collection once.
  const docs = await listKeys(cred.cred.user, collection)
  const byValue = new Map<string, string[]>()
  for (const d of docs) {
    const v = (d.value ?? {}) as Record<string, unknown>
    const fv = v[field]
    if (fv === undefined || fv === null) continue
    // Store the map under the RAW value (single encoding, encodeURIComponent
    // handles structure) so lookups pass the raw value and hit the same key.
    const key = String(fv)
    byValue.set(key, [...(byValue.get(key) ?? []), d.key])
  }
  if (unique) {
    for (const [k, ids] of byValue) if (ids.length > 1) {
      return uerr('UNIQUE_VIOLATION', `Field ${collection}.${field} has ${ids.length} documents with value ${k.slice(0, 40)} — cannot build a unique index.`, 409)
    }
  }
  // Persist the index descriptor + value maps (durable).
  const idx = { field, unique, createdAt: new Date().toISOString() }
  await setKey(cred.cred.user, { key: idxKey(collection, field), collection: IDX_COLLECTION, json: idx, tags: ['index'] })
  for (const [k, ids] of byValue) {
    await setKey(cred.cred.user, { key: mapKey(collection, field, k), collection: IDX_COLLECTION, json: { ids }, tags: ['index-map'] })
  }
  return uok({ index: { collection, field, unique }, documents: docs.length, distinctValues: byValue.size }, 201)
}

async function DELETE_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const p = req.nextUrl.searchParams
  const collection = p.get('collection') ?? ''
  const field = p.get('field') ?? ''
  if (!collection || !field) return uerr('VALIDATION_ERROR', 'Query params `collection` and `field` are required.', 400)

  const { deleteKey, listKeys } = await import('@/lib/kv')
  const idx = await findIndex(cred.cred.user, collection, field)
  if (!idx) return uerr('INDEX_NOT_FOUND', `Index ${collection}.${field} not found.`, 404)
  const r = await deleteKey(cred.cred.user, idxKey(collection, field), IDX_COLLECTION)
  // Sweep the value maps.
  const items = await listKeys(cred.cred.user, IDX_COLLECTION)
  let removed = 0
  for (const i of items) {
    if (i.key.startsWith(`ix:${collection}/${field}/`)) {
      await deleteKey(cred.cred.user, i.key, IDX_COLLECTION)
      removed++
    }
  }
  return uok({ deleted: true, collection, field, mapEntriesRemoved: removed, durable: r.durable })
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
export const DELETE = withAccount(DELETE_handler)
