import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, getPublicOrigin } from '@/lib/auth'
import { uerr, resolveCredential } from '@/lib/unified-api'
import {
  DEFAULT_CHUNK_SIZE,
  chunkExpectedSize,
  partFileName,
  planUpload,
  stagingCaption,
  sweepStaleSessions,
  validUploadId,
  validateChunkRefs,
  verifyStagedChunks,
  deleteStagedChunks,
  type ChunkRef,
  type BotTarget,
} from '@/lib/chunked-upload'
import {
  awaitDurabilityGate,
  createFileRecord,
  fileView,
  getTelegramConfig,
  resolveStorageMode,
  type FilePartRef,
} from '@/lib/data-store'
import { logAction } from '@/lib/kv'
import { getFileDownloadUrl, sendDocumentFile } from '@/lib/telegram'

type AuthResult =
  | { ok: true; user: import('@/lib/auth').AuthenticatedUser }
  | { ok: false; res: Response }

async function resolveUploadAuth(req: NextRequest, scope: 'files' | 'write' | 'read', bytesWritten = 0): Promise<AuthResult> {
  const hasApiCred = Boolean(req.headers.get('authorization') || req.headers.get('x-api-key'))
  if (hasApiCred) {
    const auth = await authenticateOrRespond(req.headers.get('authorization') || (req.headers.get('x-api-key') ? `Bearer ${req.headers.get('x-api-key')}` : null))
    if ('errorResponse' in auth) return { ok: false, res: auth.errorResponse }
    const z = authorize(auth.user, req, { scope: 'files', bytesWritten })
    if (!z.ok) return { ok: false, res: authorizeFailResponse(z) }
    return { ok: true, user: auth.user }
  }
  const cred = await resolveCredential(req, scope === 'files' ? 'write' : scope)
  if (!cred.ok) return { ok: false, res: cred.res }
  return { ok: true, user: cred.cred.user }
}

function resolveUserBotTarget(dbUserId: string): {
  storageMode: 'server' | 'custom'
  chatId: string
  botToken: string
  botApiBaseUrl: string
} | { error: string } {
  const storageMode = resolveStorageMode(dbUserId)
  if (storageMode === 'custom') {
    const custom = getTelegramConfig(dbUserId)
    const chatId = custom?.chatId?.trim() || ''
    const botToken = custom?.botToken?.trim() || ''
    const botApiBaseUrl = custom?.botApiBaseUrl?.trim() || ''
    if (!chatId || !botToken) {
      return {
        error: 'Custom Telegram configuration is incomplete — set BOTH a Chat ID and Bot Token in Settings.',
      }
    }
    return { storageMode, chatId, botToken, botApiBaseUrl }
  }
  const chatId = process.env.TELEGRAM_CHAT_ID || ''
  const botToken = process.env.TELEGRAM_BOT_TOKEN || ''
  const botApiBaseUrl = process.env.TELEGRAM_BOT_API_URL || ''
  if (!chatId || !botToken) {
    return {
      error: 'Telegram storage is not configured on this server.',
    }
  }
  return { storageMode, chatId, botToken, botApiBaseUrl }
}

function botTargetForRef(dbUserId: string, ref: Pick<ChunkRef, 'storageMode' | 'botApiBaseUrl'>): { chatId: string; bot: BotTarget } {
  if (ref.storageMode === 'custom') {
    const custom = getTelegramConfig(dbUserId)
    if (custom?.chatId?.trim() && custom?.botToken?.trim()) {
      return {
        chatId: custom.chatId.trim(),
        bot: {
          botToken: custom.botToken.trim(),
          botApiBaseUrl: ref.botApiBaseUrl?.trim() || custom.botApiBaseUrl?.trim() || '',
        },
      }
    }
  }
  return {
    chatId: process.env.TELEGRAM_CHAT_ID || '',
    bot: {
      botToken: process.env.TELEGRAM_BOT_TOKEN || '',
      botApiBaseUrl: ref.botApiBaseUrl?.trim() || process.env.TELEGRAM_BOT_API_URL || '',
    },
  }
}

export async function handleUploadInit(req: NextRequest) {
  const auth = await resolveUploadAuth(req, 'write')
  if (!auth.ok) return auth.res
  const user = auth.user

  void sweepStaleSessions()

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
  const fileName = String(body.fileName ?? body.name ?? body.filename ?? 'untitled').trim() || 'untitled'
  const mimeType = String(body.mimeType ?? body.contentType ?? 'application/octet-stream').trim() || 'application/octet-stream'
  const size = Number(body.size ?? body.bytes ?? 0)
  const label = body.label !== undefined && body.label !== null ? String(body.label).trim() || null : null
  const isPublicRaw = body.isPublic ?? body.public
  const isPublic = isPublicRaw === undefined ? true : isPublicRaw !== false && isPublicRaw !== 'false'
  const bucket = typeof body.bucket === 'string' && body.bucket.trim() ? body.bucket.trim().toLowerCase() : null
  const chunkSize = body.chunkSize !== undefined ? Number(body.chunkSize) : undefined

  const target = resolveUserBotTarget(user.dbUserId)
  if ('error' in target) {
    return uerr('STORAGE_UNAVAILABLE', target.error, 503)
  }

  let bucketAccess: 'public' | 'private' | null = null
  if (bucket) {
    const { getBucket } = await import('@/lib/buckets')
    const b = await getBucket(user, bucket)
    if (!b) return uerr('BUCKET_NOT_FOUND', `Bucket "${bucket}" does not exist — create it first.`, 404)
    bucketAccess = b.access
  }

  let plan
  try {
    plan = planUpload({
      fileName,
      mimeType,
      size,
      label,
      isPublic: bucketAccess === 'private' ? false : isPublic,
      chunkSize,
    })
  } catch (err) {
    return uerr('VALIDATION_ERROR', err instanceof Error ? err.message : 'Invalid upload plan.', 400)
  }

  return Response.json({
    ok: true,
    success: true,
    ...plan,
    bucket,
    storageMode: target.storageMode,
    maxUploadBytes: Number.MAX_SAFE_INTEGER,
    data: { ...plan, bucket, storageMode: target.storageMode, maxUploadBytes: Number.MAX_SAFE_INTEGER },
  })
}

export async function handleUploadChunk(req: NextRequest) {
  const auth = await resolveUploadAuth(req, 'write')
  if (!auth.ok) return auth.res
  const user = auth.user

  const q = req.nextUrl.searchParams
  const uploadId = q.get('uploadId') || ''
  if (!validUploadId(uploadId)) {
    return uerr('VALIDATION_ERROR', 'Invalid or missing `uploadId`.', 400)
  }

  const indexParam = q.get('index')
  const partNumberParam = q.get('partNumber')
  let index = -1
  if (indexParam !== null && /^\d+$/.test(indexParam)) {
    index = Number(indexParam)
  } else if (partNumberParam !== null && /^\d+$/.test(partNumberParam)) {
    index = Math.max(0, Number(partNumberParam) - 1)
  }
  if (!Number.isInteger(index) || index < 0) {
    return uerr('VALIDATION_ERROR', 'Invalid or missing chunk `index`.', 400)
  }

  const target = resolveUserBotTarget(user.dbUserId)
  if ('error' in target) {
    return uerr('STORAGE_UNAVAILABLE', target.error, 503)
  }

  const buf = Buffer.from(await req.arrayBuffer())
  if (buf.byteLength === 0) {
    return uerr('VALIDATION_ERROR', 'Chunk body cannot be empty.', 400)
  }
  if (buf.byteLength > 16 * 1024 * 1024) {
    return uerr('VALIDATION_ERROR', 'Individual chunk exceeds 16 MB max chunk size.', 400)
  }

  const chunkCount = q.get('chunkCount') ? Number(q.get('chunkCount')) : null
  const chunkSize = q.get('chunkSize') ? Number(q.get('chunkSize')) : null
  const totalSize = q.get('size') ? Number(q.get('size')) : null
  if (
    chunkCount &&
    chunkSize &&
    totalSize &&
    Number.isInteger(chunkCount) &&
    chunkCount > 0 &&
    Number.isFinite(chunkSize) &&
    Number.isFinite(totalSize)
  ) {
    if (index >= chunkCount) {
      return uerr('VALIDATION_ERROR', `Chunk index ${index} out of range (0..${chunkCount - 1}).`, 400)
    }
    const expected = chunkExpectedSize(totalSize, chunkSize, chunkCount, index)
    if (buf.byteLength !== expected) {
      return uerr(
        'VALIDATION_ERROR',
        `Chunk ${index} size mismatch: expected ${expected} bytes, got ${buf.byteLength}.`,
        400,
      )
    }
  }

  const fileName = partFileName(uploadId, index)
  const caption = stagingCaption(user.dbUserId, {
    size: totalSize && Number.isFinite(totalSize) ? totalSize : buf.byteLength,
    chunkCount: chunkCount && Number.isInteger(chunkCount) ? chunkCount : index + 1,
  })

  let sent = await sendDocumentFile(
    {
      file: new Blob([new Uint8Array(buf)], { type: 'application/octet-stream' }),
      fileName,
      mimeType: 'application/octet-stream',
      caption,
    },
    target.chatId,
    target.botToken,
    target.botApiBaseUrl,
  )
  if (!sent.ok && /429|too many requests|flood|timeout|network/i.test(sent.error)) {
    await new Promise((r) => setTimeout(r, 2000))
    sent = await sendDocumentFile(
      {
        file: new Blob([new Uint8Array(buf)], { type: 'application/octet-stream' }),
        fileName,
        mimeType: 'application/octet-stream',
        caption,
      },
      target.chatId,
      target.botToken,
      target.botApiBaseUrl,
    )
  }
  if (!sent.ok) {
    return uerr('STORAGE_UNAVAILABLE', sent.error, 502)
  }

  return Response.json({
    ok: true,
    success: true,
    index,
    messageId: sent.document.messageId,
    fileId: sent.document.fileId,
    bytes: buf.byteLength,
    storageMode: target.storageMode,
    botApiBaseUrl: target.botApiBaseUrl || null,
  })
}

export async function handleUploadStatus(req: NextRequest) {
  const auth = await resolveUploadAuth(req, 'read')
  if (!auth.ok) return auth.res
  const user = auth.user

  const body = (await req.json().catch(() => ({}))) as {
    uploadId?: string
    chunkCount?: number
    chunkSize?: number
    size?: number
    chunks?: ChunkRef[]
  }
  const size = Number(body.size ?? 0)
  const chunkSize = Number(body.chunkSize ?? DEFAULT_CHUNK_SIZE)
  const chunkCount = Number(body.chunkCount ?? Math.ceil(size / chunkSize))
  if (!Number.isFinite(size) || size <= 0 || !Number.isInteger(chunkCount) || chunkCount <= 0) {
    return uerr('VALIDATION_ERROR', 'Valid `size`, `chunkSize`, and `chunkCount` are required.', 400)
  }

  const refs = (Array.isArray(body.chunks) ? body.chunks : []).map((r) => ({
    ...r,
    bot: botTargetForRef(user.dbUserId, r).bot,
  }))
  const verified = await verifyStagedChunks({ size, chunkSize, chunkCount }, refs)
  return Response.json({
    ok: true,
    success: true,
    complete: verified.ok,
    missing: verified.missing,
    mismatched: verified.mismatched,
    verified: verified.verified,
  })
}

export async function handleUploadComplete(req: NextRequest) {
  const auth = await resolveUploadAuth(req, 'write')
  if (!auth.ok) return auth.res
  const user = auth.user

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
  const uploadId = String(body.uploadId ?? '')
  if (!validUploadId(uploadId)) {
    return uerr('VALIDATION_ERROR', 'Invalid or missing `uploadId`.', 400)
  }

  const fileName = String(body.fileName ?? body.name ?? body.filename ?? 'untitled').slice(0, 200) || 'untitled'
  const mimeType = String(body.mimeType ?? body.contentType ?? 'application/octet-stream') || 'application/octet-stream'
  const size = Math.floor(Number(body.size ?? 0))
  const chunkSize = Math.floor(Number(body.chunkSize ?? DEFAULT_CHUNK_SIZE))
  const chunkCount = Math.floor(Number(body.chunkCount ?? Math.ceil(size / chunkSize)))
  const label = body.label !== undefined && body.label !== null ? String(body.label).slice(0, 200).trim() || null : null
  const isPublicRaw = body.isPublic ?? body.public
  const isPublic = isPublicRaw === undefined ? true : isPublicRaw !== false && isPublicRaw !== 'false'
  const bucket = typeof body.bucket === 'string' && body.bucket.trim() ? body.bucket.trim().toLowerCase() : null

  if (!Number.isFinite(size) || size <= 0 || !Number.isInteger(chunkCount) || chunkCount <= 0) {
    return uerr('VALIDATION_ERROR', 'Invalid upload metadata (`size`, `chunkSize`, `chunkCount`).', 400)
  }

  let bucketAccess: 'public' | 'private' | null = null
  if (bucket) {
    const { getBucket } = await import('@/lib/buckets')
    const b = await getBucket(user, bucket)
    if (!b) return uerr('BUCKET_NOT_FOUND', `Bucket "${bucket}" does not exist — create it first.`, 404)
    bucketAccess = b.access
  }

  const rawChunks = (Array.isArray(body.chunks) ? body.chunks : Array.isArray(body.parts) ? body.parts : []) as Array<{
    index?: number
    partNumber?: number
    messageId?: number
    fileId?: string
    storageMode?: 'server' | 'custom'
    botApiBaseUrl?: string | null
  }>
  const normalizedRefs: ChunkRef[] = rawChunks
    .map((c) => ({
      index: typeof c.index === 'number' ? c.index : typeof c.partNumber === 'number' ? c.partNumber - 1 : -1,
      messageId: Number(c.messageId ?? 0),
      fileId: String(c.fileId ?? ''),
      storageMode: c.storageMode,
      botApiBaseUrl: c.botApiBaseUrl ?? null,
    }))
    .filter((c) => c.fileId.length > 0)

  const check = validateChunkRefs(chunkCount, normalizedRefs)
  if (!check.ok) {
    return uerr('VALIDATION_ERROR', check.error, 400)
  }

  const sortedRefs = [...normalizedRefs].sort((a, b) => a.index - b.index)
  const refsWithBot = sortedRefs.map((r) => ({
    ...r,
    bot: botTargetForRef(user.dbUserId, r).bot,
  }))

  const verified = await verifyStagedChunks({ size, chunkSize, chunkCount }, refsWithBot)
  if (!verified.ok) {
    return uerr('VALIDATION_ERROR', verified.error, 400)
  }

  const firstRef = sortedRefs[0]
  const firstBot = botTargetForRef(user.dbUserId, firstRef).bot
  const firstMeta = await getFileDownloadUrl(firstRef.fileId, firstBot.botToken, firstBot.botApiBaseUrl).catch(() => null)
  const effectiveStorageMode: 'server' | 'custom' = firstRef.storageMode ?? resolveStorageMode(user.dbUserId)

  const parts: FilePartRef[] = sortedRefs.map((r) => ({
    index: r.index,
    fileId: r.fileId,
    messageId: r.messageId > 0 ? r.messageId : null,
    bytes: chunkExpectedSize(size, chunkSize, chunkCount, r.index),
    storageMode: r.storageMode ?? effectiveStorageMode,
    botApiBaseUrl: r.botApiBaseUrl ?? null,
  }))

  const record = createFileRecord(user.dbUserId, {
    sent: {
      messageId: firstRef.messageId > 0 ? firstRef.messageId : 0,
      fileId: firstRef.fileId,
      fileUniqueId: firstRef.fileId,
      fileName,
      mimeType,
      fileSize: firstMeta?.fileSize ?? size,
    },
    fileName,
    mimeType,
    size,
    label,
    isPublic: bucketAccess === 'private' ? false : isPublic,
    storageMode: effectiveStorageMode,
    botApiBaseUrl: firstRef.botApiBaseUrl ?? null,
    bucket,
    parts: parts.length > 1 ? parts : undefined,
    chunkSize: parts.length > 1 ? chunkSize : undefined,
  })

  const durable = await awaitDurabilityGate(user.userId, 'file.upload', { budgetMs: 4000 }).catch(() => false)
  await logAction(user, 'file.upload', undefined, `${fileName} (${size} bytes, ${parts.length} chunks)`, 'api')

  const origin = getPublicOrigin(req)
  const view = fileView(record, origin)
  return Response.json({
    ok: true,
    success: true,
    file: view,
    data: { file: view, durable },
    durable,
    fileDurable: true,
    metadataPending: !durable,
    maxFileSize: Number.MAX_SAFE_INTEGER,
    maxFileUploadBytes: Number.MAX_SAFE_INTEGER,
  })
}

export async function handleUploadAbort(req: NextRequest) {
  const auth = await resolveUploadAuth(req, 'write')
  if (!auth.ok) return auth.res
  const user = auth.user

  const body = (await req.json().catch(() => ({}))) as {
    uploadId?: string
    chunks?: Array<{ messageId?: number; storageMode?: 'server' | 'custom'; botApiBaseUrl?: string | null }>
  }
  const rawChunks = Array.isArray(body.chunks) ? body.chunks : []
  const targets = rawChunks
    .filter((c) => typeof c.messageId === 'number' && c.messageId > 0)
    .map((c) => {
      const resolved = botTargetForRef(user.dbUserId, { storageMode: c.storageMode, botApiBaseUrl: c.botApiBaseUrl })
      return {
        messageId: c.messageId!,
        chatId: resolved.chatId,
        botToken: resolved.bot.botToken,
        botApiBaseUrl: resolved.bot.botApiBaseUrl,
      }
    })
  const deleted = await deleteStagedChunks(targets)
  return Response.json({ ok: true, success: true, deleted, attempted: targets.length })
}
