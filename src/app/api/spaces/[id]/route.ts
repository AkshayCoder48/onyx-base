import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody, targetCollection } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/** GET /api/spaces/{spaceId} — one space's detail: descriptor + its collections + counts. */
async function GET_handler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id: spaceId } = await params
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listCollections, findRecord } = await import('@/lib/data-store')
  const cols = listCollections(cred.cred.user.dbUserId)
  const prefix = spaceId === 'default' ? '' : `${spaceId}__`
  const mine = cols.filter((c) => (spaceId === 'default' ? !c.name.includes('__') : c.name.startsWith(prefix)))
  const desc = findRecord(cred.cred.user.dbUserId, 'default', `space:${spaceId}`)
  let description: string | null = null
  let createdAt: string | null = null
  if (desc) {
    try {
      const parsed = JSON.parse(desc.value) as { description?: string; createdAt?: string }
      description = parsed.description ?? null
      createdAt = parsed.createdAt ?? null
    } catch { /* ignore */ }
  }
  if (spaceId !== 'default' && mine.length === 0 && !desc) {
    return uerr('SPACE_NOT_FOUND', `Space "${spaceId}" not found. POST /api/spaces to create it.`, 404)
  }
  return uok({
    id: spaceId,
    name: spaceId,
    description,
    createdAt,
    collections: mine.map((c) => ({ name: c.name, records: c.records, createdAt: c.createdAt })),
    collectionCount: mine.length,
    recordCount: mine.reduce((n, c) => n + c.records, 0),
  })
}

/** PATCH /api/spaces/{spaceId} — update the descriptor { description?, name? }. */
async function PATCH_handler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id: spaceId } = await params
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const { findRecord } = await import('@/lib/data-store')
  const desc = findRecord(cred.cred.user.dbUserId, 'default', `space:${spaceId}`)
  if (!desc && spaceId !== 'default') return uerr('SPACE_NOT_FOUND', `Space "${spaceId}" not found.`, 404)
  const { setKey } = await import('@/lib/kv')
  const prev = desc ? (() => { try { return JSON.parse(desc.value) as { description?: string; createdAt?: string } } catch { return {} } })() : {}
  const r = await setKey(cred.cred.user, {
    key: `space:${spaceId}`,
    collection: 'default',
    json: { ...prev, description: body.description !== undefined ? String(body.description) : (prev.description ?? ''), createdAt: prev.createdAt ?? new Date().toISOString(), type: 'space' },
  })
  return uok({ id: spaceId, description: body.description !== undefined ? String(body.description) : (prev.description ?? ''), updatedAt: r.updatedAt, durable: r.durable })
}

/** DELETE /api/spaces/{spaceId} — delete the space + its collections (records kept unless ?purge=1). */
async function DELETE_handler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id: spaceId } = await params
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  if (spaceId === 'default') return uerr('VALIDATION_ERROR', 'The default space cannot be deleted.', 400)
  const { listCollections, findRecord, deleteRecord } = await import('@/lib/data-store')
  const { deleteKey } = await import('@/lib/kv')
  const cols = listCollections(cred.cred.user.dbUserId)
  const mine = cols.filter((c) => c.name.startsWith(`${spaceId}__`))
  const desc = findRecord(cred.cred.user.dbUserId, 'default', `space:${spaceId}`)
  if (mine.length === 0 && !desc) return uerr('SPACE_NOT_FOUND', `Space "${spaceId}" not found.`, 404)
  const purge = req.nextUrl.searchParams.get('purge') === '1'
  let deletedCollections = 0
  let deletedRecords = 0
  if (purge) {
    const { deleteCollection } = await import('@/lib/data-store')
    for (const c of mine) {
      deletedRecords += c.records
      deleteCollection(cred.cred.user.dbUserId, c.name)
      deletedCollections++
    }
  }
  if (desc) await deleteKey(cred.cred.user, `space:${spaceId}`, 'default')
  return uok({ deleted: true, id: spaceId, collectionsRemoved: purge ? deletedCollections : 0, recordsDeleted: purge ? deletedRecords : 0, purged: purge, note: purge ? 'Space + its collections and records deleted.' : 'Space descriptor deleted; collections kept (pass ?purge=1 to delete them).' })
}

export const GET = withAccount(GET_handler)
export const PATCH = withAccount(PATCH_handler)
export const DELETE = withAccount(DELETE_handler)
