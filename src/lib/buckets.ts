/**
 * Onyx Base — object-storage buckets over the file layer.
 *
 * A bucket groups stored files under an access policy:
 *   - `public`  → files are link-shareable exactly like today (per-file
 *                 isPublic rules apply).
 *   - `private` → NO file in the bucket is served without a signed token or
 *                 owner auth — even when the file row says isPublic.
 *
 * Buckets are records in the reserved `__buckets__` system collection, so
 * they are durable (Telegram-mirrored), engine-scoped to the owner account
 * (RLS: no cross-account bucket access), and instantly readable cross-instance
 * via the normal account sync.
 */

import { listKeysWithRehydrate, getKey, setKey, deleteKey } from '@/lib/kv'
import type { AuthenticatedUser } from '@/lib/auth'

export const SYSTEM_BUCKETS_COLLECTION = '__buckets__'

export type BucketAccess = 'public' | 'private'

export interface BucketDef {
  name: string
  access: BucketAccess
  createdAt: string
  updatedAt: string
}

export const MAX_BUCKET_NAME = 48
const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/

export function validateBucketName(name: unknown): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof name !== 'string' || !name.trim()) return { ok: false, error: 'Bucket name is required.' }
  const n = name.trim().toLowerCase()
  if (n.length > MAX_BUCKET_NAME) return { ok: false, error: `Bucket name must be ≤ ${MAX_BUCKET_NAME} characters.` }
  if (!BUCKET_NAME_RE.test(n)) {
    return { ok: false, error: 'Bucket names are lowercase letters, digits, underscores and hyphens (must start with letter/digit).' }
  }
  if (n === 'default') return { ok: false, error: 'The bucket name "default" is reserved.' }
  return { ok: true, name: n }
}

/** All buckets for the account (converged read). */
export async function listBuckets(user: AuthenticatedUser): Promise<BucketDef[]> {
  const records = await listKeysWithRehydrate(user, SYSTEM_BUCKETS_COLLECTION).catch(() => [])
  const out: BucketDef[] = []
  for (const r of records) {
    const v = typeof r.value === 'string' ? safeParse(r.value) : r.value
    if (v && typeof v === 'object' && typeof (v as BucketDef).name === 'string') {
      out.push(normalizeBucket(v as Record<string, unknown>))
    }
  }
  out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
  return out
}

/** One bucket by name (null when absent). */
export async function getBucket(user: AuthenticatedUser, name: string): Promise<BucketDef | null> {
  const rec = await getKey(user, name, SYSTEM_BUCKETS_COLLECTION)
  if (!rec) return null
  const v = typeof rec.value === 'string' ? safeParse(rec.value) : rec.value
  if (!v || typeof v !== 'object' || typeof (v as BucketDef).name !== 'string') return null
  return normalizeBucket(v as Record<string, unknown>)
}

/** Create a bucket (409 semantics reported via `existed`). */
export async function createBucket(
  user: AuthenticatedUser,
  name: string,
  access: BucketAccess,
): Promise<{ ok: true; bucket: BucketDef; existed: boolean; durable: boolean } | { ok: false; error: string }> {
  const nameCheck = validateBucketName(name)
  if (!nameCheck.ok) return { ok: false, error: nameCheck.error }
  const existing = await getBucket(user, nameCheck.name)
  const now = new Date().toISOString()
  const bucket: BucketDef = { name: nameCheck.name, access, createdAt: existing?.createdAt ?? now, updatedAt: now }
  const res = await setKey(user, { collection: SYSTEM_BUCKETS_COLLECTION, key: bucket.name, json: bucket, source: 'api' })
  return { ok: true, bucket, existed: !!existing, durable: res.durable }
}

/** Update a bucket's access policy. */
export async function updateBucketAccess(
  user: AuthenticatedUser,
  name: string,
  access: BucketAccess,
): Promise<{ ok: true; durable: boolean } | { ok: false; error: string }> {
  const existing = await getBucket(user, name)
  if (!existing) return { ok: false, error: `Bucket "${name}" does not exist.` }
  const updated: BucketDef = { ...existing, access, updatedAt: new Date().toISOString() }
  const res = await setKey(user, { collection: SYSTEM_BUCKETS_COLLECTION, key: existing.name, json: updated, source: 'api' })
  return { ok: true, durable: res.durable }
}

/** Delete a bucket (the bucket only — files keep existing, they fall back to
 * the default public behavior governed by their own isPublic flag). */
export async function deleteBucket(
  user: AuthenticatedUser,
  name: string,
): Promise<{ ok: true; durable: boolean } | { ok: false; error: string }> {
  const existing = await getBucket(user, name)
  if (!existing) return { ok: false, error: `Bucket "${name}" does not exist.` }
  const res = await deleteKey(user, name, SYSTEM_BUCKETS_COLLECTION, 'api')
  return { ok: true, durable: res.removed ? res.durable : false }
}

/**
 * Effective access rule for a file row:
 *   private bucket ⇒ private file (signed token / owner auth required);
 *   otherwise      ⇒ the file's own isPublic flag governs.
 * (A public bucket NEVER makes a private file public.)
 */
export function effectiveFileIsPublic(file: { isPublic: boolean; bucket?: string | null }, privateBuckets: Set<string>): boolean {
  if (file.bucket && privateBuckets.has(file.bucket)) return false
  return file.isPublic
}

function normalizeBucket(v: Record<string, unknown>): BucketDef {
  return {
    name: String(v.name ?? ''),
    access: v.access === 'private' ? 'private' : 'public',
    createdAt: String(v.createdAt ?? new Date().toISOString()),
    updatedAt: String(v.updatedAt ?? v.createdAt ?? new Date().toISOString()),
  }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
