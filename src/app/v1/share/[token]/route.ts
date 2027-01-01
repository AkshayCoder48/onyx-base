import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { fail, ok } from '@/lib/auth'
import {
  resolveShareToken,
  shareTargetFor,
  findRecord,
  findRecordAsync,
  addLog,
} from '@/lib/data-store'
import { isRecordExpired } from '@/lib/kv'

export const runtime = 'nodejs'

/**
 * GET /v1/share/[token] — V3 public read endpoint.
 *
 * PUBLIC, unauthenticated, safe to call from public HTML. The token is
 * resolved by HASH (O(1) index), scoped (key / collection via ?key= /
 * account via ?collection=&key=) and permission-checked ('read', or
 * 'download' for file records).
 *
 * Response: { ok, key, value, type, collection, updatedAt, tags, expiresAt }
 * A valid token whose target key does not exist (yet) returns value:null —
 * public consumers can detect null instead of crashing.
 */
async function GET_handler(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params
  const ip =
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    req.headers.get('x-real-ip') ||
    'unknown'

  const resolved = await resolveShareToken(token, ip, 'read')
  if (!resolved.ok) {
    return fail(resolved.reason, resolved.status)
  }
  const rec = resolved.record

  const target = shareTargetFor(rec, {
    collection: req.nextUrl.searchParams.get('collection'),
    key: req.nextUrl.searchParams.get('key'),
  })
  if ('error' in target) {
    return fail(target.error, 400)
  }
  const { collection, key } = target

  // Prefer the async read-through (cold shards download lazily).
  const record =
    (await findRecordAsync(rec.userId, collection, key).catch(() => undefined)) ??
    findRecord(rec.userId, collection, key)
  if (!record || isRecordExpired(record)) {
    return ok({
      key,
      value: null,
      type: 'null',
      collection,
      updatedAt: null,
      note: 'Key does not exist yet.',
    })
  }

  let parsed: unknown = record.value
  try {
    parsed = JSON.parse(record.value)
  } catch {
    /* keep raw string */
  }

  // Log the public access against the owner's account (source: 'share').
  try {
    addLog({
      dbUserId: rec.userId,
      action: 'share_read',
      key,
      detail: `collection=${collection} ip=${ip} token=${rec.tokenPrefix}…`,
      source: 'share',
      ip,
    })
  } catch {
    /* best-effort */
  }

  return ok({
    key: record.key,
    value: parsed,
    type: record.valueType,
    collection: record.collection,
    updatedAt: record.updatedAt,
    tags: record.tags ?? null,
    expiresAt: record.expiresAt ?? null,
  })
}

export const GET = withAccount(GET_handler)
