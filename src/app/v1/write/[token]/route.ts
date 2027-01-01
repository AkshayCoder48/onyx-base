import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { fail, ok, coerceValue, detectValueType } from '@/lib/auth'
import {
  resolveShareToken,
  shareTargetFor,
  findRecord,
  findRecordAsync,
  upsertRecord,
  addLog,
  resolveChatId,
  resolveBotToken,
  findUserByDbId,
} from '@/lib/data-store'
import { isRecordExpired } from '@/lib/kv'
import { fireWebhook } from '@/lib/db-features'

export const runtime = 'nodejs'
export const maxDuration = 30

/**
 * POST /v1/write/[token] — V3 public write endpoint.
 *
 * PUBLIC, unauthenticated write surface for public HTML (counters,
 * guestbooks, leaderboards). The token is hash-resolved, scope-aware
 * (?key= for collection/account-scoped tokens) and permission-checked per op:
 *
 *   { "op": "set",    "value": "hello" }   — write|update (creates data)
 *   { "op": "incr",   "amount": 1 }        — write|update (clamped)
 *   { "op": "append", "value": "line\n" }  — write|update (length-capped)
 *   { "op": "del" }                        — delete permission
 *
 * Rate-limited per IP (per token), optionally TTL'd, optionally value-length
 * capped. The owner's master API key is NEVER exposed — the write runs on the
 * owner's behalf.
 */
async function POST_handler(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params
  const ip =
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    req.headers.get('x-real-ip') ||
    'unknown'

  // ── Parse body ──
  let body: Record<string, unknown> = {}
  try {
    body = await req.json()
  } catch {
    return fail('Request body must be valid JSON.', 400)
  }

  const op = typeof body.op === 'string' ? body.op : 'set'
  if (op !== 'set' && op !== 'incr' && op !== 'append' && op !== 'del') {
    return fail('`op` must be one of: set, incr, append, del.', 400)
  }

  // ── Resolve + authorize the share token (delete needs the delete permission) ──
  const needed = op === 'del' ? 'delete' : 'write'
  const resolved = await resolveShareToken(token, ip, needed)
  if (!resolved.ok) {
    return fail(resolved.reason, resolved.status)
  }
  const rec = resolved.record

  if (op !== 'del' && !rec.allowedOps.includes(op as 'set' | 'incr' | 'append')) {
    return fail(`This token does not allow the "${op}" operation.`, 403)
  }

  const target = shareTargetFor(rec, {
    collection: req.nextUrl.searchParams.get('collection'),
    key: (body.key as string) || req.nextUrl.searchParams.get('key'),
  })
  if ('error' in target) {
    return fail(target.error, 400)
  }
  const { collection, key } = target
  const ownerDbId = rec.userId
  const chatId = resolveChatId(ownerDbId)
  const botToken = resolveBotToken(ownerDbId)
  const botApiBaseUrl = ''
  const owner = findUserByDbId(ownerDbId)
  const publicUserId = owner?.userId ?? 'shared'
  const existing =
    (await findRecordAsync(ownerDbId, collection, key).catch(() => undefined)) ??
    findRecord(ownerDbId, collection, key)

  const user = { userId: publicUserId, dbUserId: ownerDbId, apiKeyId: 'share-token', apiKeyName: `share ${rec.tokenPrefix}…`, isAdmin: false }

  // ── delete op ──
  if (op === 'del') {
    if (!existing || isRecordExpired(existing)) {
      return fail('Key not found.', 404)
    }
    // Owner-scoped delete (tombstone + durable flush on its own gate).
    const { deleteKey } = await import('@/lib/kv')
    const r = await deleteKey(user, key, collection, 'share')
    return ok({
      op: 'del',
      key,
      collection,
      deleted: true,
      durable: r.durable,
    })
  }

  // ── Handle each op ──
  if (op === 'set') {
    const rawValue = body.value
    if (rawValue === undefined) {
      return fail('`value` is required for the "set" op.', 400)
    }
    let value: unknown
    let valueType: string
    if (typeof rawValue === 'string') {
      const coerced = coerceValue(rawValue)
      value = coerced.value
      valueType = coerced.type
    } else {
      value = rawValue
      valueType = detectValueType(rawValue)
    }
    const serialized = JSON.stringify(value)
    if (rec.maxValueLength && serialized.length > rec.maxValueLength) {
      return fail(
        `Value too long (${serialized.length} bytes; max ${rec.maxValueLength}).`,
        413,
      )
    }
    const { record } = upsertRecord(ownerDbId, publicUserId, {
      collection,
      key,
      value: serialized,
      valueType,
      chatId,
      botToken,
      botApiBaseUrl,
    })
    try {
      addLog({
        dbUserId: ownerDbId,
        action: 'share_write',
        key,
        detail: `op=set collection=${collection} ip=${ip}`,
        source: 'share',
        ip,
      })
    } catch {
      /* best-effort */
    }
    fireWebhook(user, 'record.set', { collection, key, via: 'share-token', ip })
    return ok({ op: 'set', key: record.key, value, type: valueType, collection })
  }

  if (op === 'incr') {
    const amount = Number(body.amount ?? 1)
    if (!Number.isFinite(amount)) {
      return fail('`amount` must be a finite number for the "incr" op.', 400)
    }
    let current = 0
    if (existing && !isRecordExpired(existing)) {
      try {
        const parsed = JSON.parse(existing.value)
        if (typeof parsed === 'number' && Number.isFinite(parsed)) current = parsed
      } catch {
        /* keep 0 */
      }
    }
    let next = current + amount
    if (rec.incrMin !== null && next < rec.incrMin) next = rec.incrMin
    if (rec.incrMax !== null && next > rec.incrMax) next = rec.incrMax
    const serialized = JSON.stringify(next)
    const { record } = upsertRecord(ownerDbId, publicUserId, {
      collection,
      key,
      value: serialized,
      valueType: 'number',
      chatId,
      botToken,
      botApiBaseUrl,
    })
    try {
      addLog({
        dbUserId: ownerDbId,
        action: 'share_write',
        key,
        detail: `op=incr amount=${amount} → ${next} ip=${ip}`,
        source: 'share',
        ip,
      })
    } catch {
      /* best-effort */
    }
    fireWebhook(user, 'record.set', { collection, key, via: 'share-token:incr', ip })
    return ok({ op: 'incr', key: record.key, value: next, previous: current, type: 'number', collection })
  }

  // op === 'append'
  const chunk = body.value
  if (chunk === undefined) {
    return fail('`value` is required for the "append" op.', 400)
  }
  const chunkStr = typeof chunk === 'string' ? chunk : JSON.stringify(chunk)
  const currentStr = existing && !isRecordExpired(existing)
    ? (() => {
        try {
          return JSON.parse(existing.value)
        } catch {
          return existing.value
        }
      })()
    : ''
  const baseStr = typeof currentStr === 'string' ? currentStr : JSON.stringify(currentStr)
  const nextStr = baseStr + chunkStr
  const serialized = JSON.stringify(nextStr)
  if (rec.maxValueLength && serialized.length > rec.maxValueLength) {
    return fail(
      `Resulting value too long (${serialized.length} bytes; max ${rec.maxValueLength}).`,
      413,
    )
  }
  const { record } = upsertRecord(ownerDbId, publicUserId, {
    collection,
    key,
    value: serialized,
    valueType: 'string',
    chatId,
    botToken,
    botApiBaseUrl,
  })
  try {
    addLog({
      dbUserId: ownerDbId,
      action: 'share_write',
      key,
      detail: `op=append +${chunkStr.length}b ip=${ip}`,
      source: 'share',
      ip,
    })
  } catch {
    /* best-effort */
  }
  fireWebhook(user, 'record.set', { collection, key, via: 'share-token:append', ip })
  return ok({ op: 'append', key: record.key, value: nextStr, type: 'string', collection })
}

export const POST = withAccount(POST_handler)
