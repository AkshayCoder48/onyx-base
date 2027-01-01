import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody, valueTooLarge, MAX_VALUE_BYTES } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET  /api/snapshots — list snapshots (metadata).
 * POST /api/snapshots — create a manual snapshot { label?, collections? }.
 * The {id}, {id}/download, {id}/restore and DELETE live in the catch-all
 * child ([...segments]).
 */

const SNAP_COLLECTION = 'snapshots'

async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listKeys } = await import('@/lib/kv')
  const items = await listKeys(cred.cred.user, SNAP_COLLECTION)
  const snaps = items
    .filter((i) => i.key.startsWith('snap:'))
    .map((i) => {
      const v = (i.value ?? {}) as { label?: string | null; createdAt?: string; collections?: Record<string, Record<string, unknown>>; documents?: number }
      return { id: i.key.slice(5), label: v.label ?? null, createdAt: v.createdAt ?? i.createdAt, collections: Object.keys(v.collections ?? {}).length, documents: v.documents ?? 0 }
    })
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
  return uok({ snapshots: snaps, count: snaps.length })
}

async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const only = Array.isArray(body.collections) ? (body.collections as string[]).map(String) : null

  // exportData returns a FLAT map "<collection>.<key>" → value; regroup per
  // collection so the snapshot document is { collections: { name: { key: value } } }.
  const { exportData } = await import('@/lib/kv')
  const flat = await exportData(cred.cred.user)
  const collections: Record<string, Record<string, unknown>> = {}
  for (const [fullKey, value] of Object.entries(flat ?? {})) {
    if (only && !only.some((c) => fullKey.startsWith(`${c}.`))) continue
    // System-namespace records (snapshots/indexes/relations/etc.) are
    // excluded from user snapshots — they hold engine metadata.
    if (/^(snapshots|indexes|relations|functions|cache:)/.test(fullKey)) continue
    const dot = fullKey.indexOf('.')
    const collection = dot === -1 ? 'default' : fullKey.slice(0, dot)
    const key = dot === -1 ? fullKey : fullKey.slice(dot + 1)
    ;(collections[collection] ??= {})[key] = value
  }
  const documents = Object.values(collections).reduce((a, c) => a + Object.keys(c).length, 0)
  const snapId = `snap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const doc = { label: body.label ? String(body.label).slice(0, 100) : null, createdAt: new Date().toISOString(), collections, documents }
  if (valueTooLarge(doc)) return uerr('PAYLOAD_TOO_LARGE', `Snapshot exceeds the ${MAX_VALUE_BYTES}-byte record limit — snapshot per-collection instead (pass collections: [name]).`, 413)
  const { setKey } = await import('@/lib/kv')
  const r = await setKey(cred.cred.user, { key: `snap:${snapId}`, collection: SNAP_COLLECTION, json: doc, tags: ['snapshot'] })
  return uok({ snapshot: { id: snapId, label: doc.label, createdAt: doc.createdAt, collections: Object.keys(collections).length, documents }, durable: r.durable }, 201)
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
