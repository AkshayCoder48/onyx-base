import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody, valueTooLarge, MAX_VALUE_BYTES } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Relations API (PRD §4 "Relations") ─────────────────────────────────────
 *
 * Link documents between collections and run basic relational queries.
 * Relations are stored as records in the `relations` system collection:
 *   rel:<fromCollection>/<fromId> → { to: [{ collection, id }], updatedAt }
 * (one record per source document; multiple targets supported — PRD:
 * "Link documents between collections / Reference other documents").
 *
 * PUT    /api/relations/{fromCollection}/{fromId}   — set the full target list
 *                                                    { targets: [{collection, id}] }.
 * POST   /api/relations/{fromCollection}/{fromId}   — append one target
 *                                                    { target: { collection, id } }.
 * GET    /api/relations/{fromCollection}/{fromId}   — read the link list.
 * DELETE /api/relations/{fromCollection}/{fromId}?target=<col>/<id> — remove one
 *                                                    target (or the whole link without target).
 * GET    /api/relations/{fromCollection}/{fromId}/resolve — hydrate the referenced
 *                                                    documents (basic relational join).
 * POST   /api/relations/query — reverse lookup: { collection, id } → documents
 *                                                    in ANY collection referencing it.
 */

const REL_COLLECTION = 'relations'
const relKey = (from: string, id: string) => `rel:${from}/${id}`

interface Target { collection: string; id: string }
const isTarget = (t: unknown): t is Target =>
  !!t && typeof t === 'object' && typeof (t as Target).collection === 'string' && typeof (t as Target).id === 'string'

async function readRel(user: import('@/lib/auth').AuthenticatedUser, from: string, id: string): Promise<{ targets: Target[]; updatedAt: string } | null> {
  const { getKey } = await import('@/lib/kv')
  const r = await getKey(user, relKey(from, id), REL_COLLECTION)
  const v = r?.value as { targets?: Target[] } | null
  return v && Array.isArray(v.targets) ? { targets: v.targets.filter(isTarget), updatedAt: r!.updatedAt } : null
}

async function writeRel(user: import('@/lib/auth').AuthenticatedUser, from: string, id: string, targets: Target[]) {
  const { setKey } = await import('@/lib/kv')
  const value = { targets, updatedAt: new Date().toISOString() }
  if (valueTooLarge(value)) return uerr('PAYLOAD_TOO_LARGE', `Relation list exceeds the ${MAX_VALUE_BYTES}-byte limit.`, 413)
  const r = await setKey(user, { key: relKey(from, id), collection: REL_COLLECTION, json: value, tags: ['relation'] })
  return { durable: r.durable }
}

async function GET_handler(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) {
  const { segments } = await params
  const [from, id, action] = segments ?? []
  if (!from || !id) return uerr('VALIDATION_ERROR', 'Path: /api/relations/{collection}/{documentId}', 400)
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const rel = await readRel(cred.cred.user, from, id)

  if (action === 'resolve') {
    if (!rel) return uok({ from, id, documents: [], note: 'No relations recorded.' })
    const { getKey } = await import('@/lib/kv')
    const documents: Array<{ collection: string; id: string; found: boolean; value: unknown }> = []
    for (const t of rel.targets.slice(0, 100)) {
      const doc = await getKey(cred.cred.user, t.id, t.collection).catch(() => null)
      documents.push({ collection: t.collection, id: t.id, found: !!doc, value: doc?.value ?? null })
    }
    return uok({ from, id, documents, resolved: documents.filter((d) => d.found).length })
  }
  if (action) return uerr('VALIDATION_ERROR', `Unknown action "${action}".`, 400)
  return uok({ from, id, targets: rel?.targets ?? [], count: rel?.targets.length ?? 0, updatedAt: rel?.updatedAt ?? null })
}

async function PUT_handler(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) {
  const { segments } = await params
  const [from, id] = segments ?? []
  if (!from || !id) return uerr('VALIDATION_ERROR', 'Path: /api/relations/{collection}/{documentId}', 400)
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const targets = (Array.isArray(body.targets) ? body.targets : []).filter(isTarget)
  if (targets.length > 100) return uerr('VALIDATION_ERROR', 'A document may reference at most 100 targets.', 400)
  const w = await writeRel(cred.cred.user, from, id, targets)
  return uok({ from, id, targets, count: targets.length, ...w }, 201)
}

async function POST_handler(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) {
  const { segments } = await params
  const [from, id] = segments ?? []
  if (!from || !id) return uerr('VALIDATION_ERROR', 'Path: /api/relations/{collection}/{documentId}', 400)
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res

  // Reverse lookup (basic relational query): who references me?
  if (!from.includes('/') && id === 'query') {
    // handled by dedicated /api/relations/query below — unreachable here.
  }
  const body = await jsonBody(req)
  const rel = await readRel(cred.cred.user, from, id)
  const targets = [...(rel?.targets ?? [])]
  const t = body.target
  if (!isTarget(t)) return uerr('VALIDATION_ERROR', 'Field `target` must be { collection, id }.', 400)
  if (!targets.some((x) => x.collection === t.collection && x.id === t.id)) targets.push(t)
  if (targets.length > 100) return uerr('VALIDATION_ERROR', 'A document may reference at most 100 targets.', 400)
  const w = await writeRel(cred.cred.user, from, id, targets)
  return uok({ from, id, targets, added: t, count: targets.length, ...w }, 201)
}

async function DELETE_handler(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) {
  const { segments } = await params
  const [from, id] = segments ?? []
  if (!from || !id) return uerr('VALIDATION_ERROR', 'Path: /api/relations/{collection}/{documentId}', 400)
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const rel = await readRel(cred.cred.user, from, id)
  if (!rel) return uerr('RELATION_NOT_FOUND', `No relations recorded for ${from}/${id}.`, 404)

  const target = req.nextUrl.searchParams.get('target')
  if (!target) {
    const { deleteKey } = await import('@/lib/kv')
    const r = await deleteKey(cred.cred.user, relKey(from, id), REL_COLLECTION)
    return uok({ deleted: true, removed: 'all', durable: r.durable })
  }
  const [tcol, tid] = target.split('/')
  if (!tcol || !tid) return uerr('VALIDATION_ERROR', '`target` must be <collection>/<id>.', 400)
  const kept = rel.targets.filter((t) => !(t.collection === tcol && t.id === tid))
  if (kept.length === rel.targets.length) return uerr('RELATION_NOT_FOUND', `Target ${target} not linked.`, 404)
  const w = await writeRel(cred.cred.user, from, id, kept)
  return uok({ deleted: true, removed: { collection: tcol, id: tid }, remaining: kept.length, ...w })
}

export const GET = withAccount(GET_handler)
export const PUT = withAccount(PUT_handler)
export const POST = withAccount(POST_handler)
export const DELETE = withAccount(DELETE_handler)
