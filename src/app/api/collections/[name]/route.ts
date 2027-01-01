import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/collections/{name} — collection info + key list (paginated).
 *   ?limit=&offset=&prefix= filter + total count.
 */
async function GET_handler(req: NextRequest, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { checkCollectionAllowed } = await import('@/lib/unified-api')
  const deny = checkCollectionAllowed(cred.cred, name)
  if (deny) return uerr('COLLECTION_FORBIDDEN', deny, 403)
  const { listCollections } = await import('@/lib/data-store')
  const info = listCollections(cred.cred.user.dbUserId).find((c) => c.name === name)
  const { listKeysRaw } = await import('@/lib/kv')
  const p = req.nextUrl.searchParams
  // PERF: raw listing — parse ONLY the returned page (the old path parsed
  // every value in the collection to serve one 100-row page).
  let items = await listKeysRaw(cred.cred.user, name)
  const prefix = p.get('prefix') ?? ''
  if (prefix) items = items.filter((i) => i.key.startsWith(prefix))
  const limit = Math.min(Math.max(Number(p.get('limit') ?? 100), 1), 500)
  const offset = Math.max(Number(p.get('offset') ?? 0), 0)
  const total = items.length
  const page = items.slice(offset, offset + limit).map((r) => {
    let parsed: unknown = r.value
    if (r.valueRef?.fileId) parsed = `[large value — ${r.valueRef.bytes} bytes, fetch via GET]`
    else {
      try { parsed = JSON.parse(r.value) } catch { /* keep raw */ }
    }
    return {
      key: r.key,
      value: parsed,
      valueType: r.valueType,
      collection: r.collection,
      updatedAt: r.updatedAt,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt ?? null,
      tags: r.tags ?? null,
    }
  })
  return uok({
    name,
    exists: Boolean(info) || items.length > 0,
    records: info?.records ?? total,
    createdAt: info?.createdAt ?? null,
    items: page,
    count: total,
    limit,
    offset,
  })
}

/** PATCH /api/collections/{name} — rename { name: 'newName' } (records re-keyed). */
async function PATCH_handler(req: NextRequest, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const newName = String(body.name ?? '').trim()
  if (!newName) return uerr('VALIDATION_ERROR', 'Field `name` (new name) is required for rename.', 400)
  if (name === 'default') return uerr('VALIDATION_ERROR', 'The default collection cannot be renamed.', 400)
  const { listKeys, setKeysBulk, deleteKey } = await import('@/lib/kv')
  const items = await listKeys(cred.cred.user, name)
  if (items.length === 0) {
    // Empty or missing: creating the new name is the honest result.
    const { createCollectionName } = await import('@/lib/data-store')
    const c = createCollectionName(cred.cred.user.dbUserId, newName)
    if ('error' in (c as { error?: string })) return uerr('VALIDATION_ERROR', String((c as { error?: string }).error), 400)
    return uok({ renamed: true, from: name, to: newName, moved: 0, note: 'Source was empty; target collection created.' })
  }
  const entries = items.map((i) => ({ key: i.key, collection: newName, value: i.value, tags: i.tags ?? null }))
  const r = await setKeysBulk(cred.cred.user, entries as never, 'unified-rename')
  for (const i of items) await deleteKey(cred.cred.user, i.key, name, 'unified-rename')
  const moved = r.results.filter((x) => x.ok).length
  return uok({ renamed: true, from: name, to: newName, moved, failed: r.results.length - moved, durable: r.durable })
}

/**
 * DELETE /api/collections/{name} — delete the collection + its records.
 *   ?purge=0 keeps records (default purge=1 deletes them).
 */
async function DELETE_handler(req: NextRequest, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  if (name === 'default') return uerr('VALIDATION_ERROR', 'The default collection cannot be deleted.', 400)
  const { checkCollectionAllowed } = await import('@/lib/unified-api')
  const deny = checkCollectionAllowed(cred.cred, name)
  if (deny) return uerr('COLLECTION_FORBIDDEN', deny, 403)
  const { deleteCollection, resolveChatId, awaitDurabilityGate } = await import('@/lib/data-store')
  const chatId = resolveChatId(cred.cred.user.dbUserId)
  const removed = deleteCollection(cred.cred.user.dbUserId, name, chatId)
  if (removed === null) return uerr('COLLECTION_NOT_FOUND', `Collection "${name}" not found.`, 404)
  const durable = await awaitDurabilityGate(cred.cred.user.userId, `collection.delete:${name}`)
  return uok({ deleted: true, name, recordsDeleted: removed, durable })
}

export const GET = withAccount(GET_handler)
export const PATCH = withAccount(PATCH_handler)
export const DELETE = withAccount(DELETE_handler)
