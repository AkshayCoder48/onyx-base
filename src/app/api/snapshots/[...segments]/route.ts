import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * Per-snapshot routes (catch-all):
 *
 * GET    /api/snapshots/{id}           — snapshot metadata: collections, documents, bytes.
 * GET    /api/snapshots/{id}/download  — the snapshot JSON itself.
 * POST   /api/snapshots/{id}/restore   — restore: re-import every collection (upsert).
 * DELETE /api/snapshots/{id}           — delete the snapshot.
 *
 * List + create live in the parent route (src/app/api/snapshots/route.ts).
 */

const SNAP_COLLECTION = 'snapshots'
const snapKey = (id: string) => `snap:${id}`

interface SnapDoc { label: string | null; createdAt: string; collections: Record<string, Record<string, unknown>>; documents: number }

async function loadSnap(user: import('@/lib/auth').AuthenticatedUser, id: string): Promise<SnapDoc | null> {
  const { getKey } = await import('@/lib/kv')
  const r = await getKey(user, snapKey(id), SNAP_COLLECTION)
  return r ? (r.value as SnapDoc) : null
}

async function GET_handler(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) {
  const { segments } = await params
  const [id, action] = segments ?? []
  if (!id) return uerr('VALIDATION_ERROR', 'Snapshot id required.', 400)
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res

  const snap = await loadSnap(cred.cred.user, id)
  if (!snap) return uerr('SNAPSHOT_NOT_FOUND', `Snapshot "${id}" not found.`, 404)

  if (action === 'download') {
    return uok({ snapshot: snap, downloadedAt: new Date().toISOString() })
  }
  if (action) return uerr('VALIDATION_ERROR', `Unknown action "${action}".`, 400)
  return uok({
    id,
    label: snap.label,
    createdAt: snap.createdAt,
    collections: Object.keys(snap.collections ?? {}).map((name) => ({ name, documents: Object.keys(snap.collections[name] ?? {}).length })),
    documents: snap.documents,
    totalBytes: Buffer.byteLength(JSON.stringify(snap.collections ?? {}), 'utf8'),
  })
}

async function POST_handler(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) {
  const { segments } = await params
  const [id, action] = segments ?? []
  if (action !== 'restore') return uerr('VALIDATION_ERROR', 'Only /api/snapshots/{id}/restore is POSTable here (create → POST /api/snapshots).', 400)
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res

  const snap = await loadSnap(cred.cred.user, id)
  if (!snap) return uerr('SNAPSHOT_NOT_FOUND', `Snapshot "${id}" not found.`, 404)
  const { importRecords } = await import('@/lib/kv')
  const inputs: Array<{ key: string; collection: string; json: unknown }> = []
  for (const [name, records] of Object.entries(snap.collections ?? {})) {
    for (const [key, value] of Object.entries(records ?? {})) inputs.push({ key, collection: name, json: value })
  }
  if (inputs.length === 0) return uok({ restored: true, id, imported: 0, note: 'Snapshot held no records.' })
  const r = await importRecords(cred.cred.user, inputs, 'snapshot-restore')
  return uok({ restored: true, id, label: snap.label, collections: Object.keys(snap.collections ?? {}).length, imported: r.imported, durable: r.durable, mode: 'upsert (current data kept, snapshot values re-applied)' })
}

async function DELETE_handler(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) {
  const { segments } = await params
  const [id] = segments ?? []
  if (!id) return uerr('VALIDATION_ERROR', 'Snapshot id required.', 400)
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const { deleteKey } = await import('@/lib/kv')
  const r = await deleteKey(cred.cred.user, snapKey(id), SNAP_COLLECTION)
  if (!r.removed) return uerr('SNAPSHOT_NOT_FOUND', `Snapshot "${id}" not found.`, 404)
  return uok({ deleted: true, id, durable: r.durable })
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
export const DELETE = withAccount(DELETE_handler)
