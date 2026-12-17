import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, ok, fail, getPublicOrigin } from '@/lib/auth'
import { findFileByIdWithRehydrate, resolveFileBotToken, resolveFileBotApiBaseUrl } from '@/lib/data-store'
import {
  getCachedTelegramDirectUrl,
  invalidateCachedFileUrl,
} from '@/lib/telegram'
import { DOWNLOAD_LINK_TTL_MS, mintFreshDownloadToken } from '@/lib/download-token'
import { logAction } from '@/lib/kv'

export const runtime = 'nodejs'

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const z = authorize(user, req, { scope: 'files' })
  if (!z.ok) return authorizeFailResponse(z)

  const { id } = await params
  const file = await findFileByIdWithRehydrate(user.dbUserId, user.userId, id)
  if (!file) return fail('File not found.', 404)

  const origin = getPublicOrigin(req)
  const proxyUrl = `${origin}/f/${file.fileId}`
  let minted: { token: string; expiresAt: number } | null = null
  try {
    minted = mintFreshDownloadToken(file.fileId)
  } catch {
    minted = null
  }
  const signedProxyUrl = minted
    ? `${proxyUrl}${proxyUrl.includes('?') ? '&' : '?'}t=${encodeURIComponent(minted.token)}&e=${minted.expiresAt}`
    : proxyUrl

  if (Array.isArray(file.parts) && file.parts.length > 0) {
    const expiresAt = minted?.expiresAt ?? Date.now() + DOWNLOAD_LINK_TTL_MS
    await logAction(user, 'file.link', undefined, `${file.fileName} (chunked=${file.parts.length})`, 'api')
    return ok({
      url: file.isPublic ? proxyUrl : signedProxyUrl,
      proxyUrl,
      signedProxyUrl,
      signedExpiresAt: minted?.expiresAt ?? null,
      expiresAt,
      expiresInSec: Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)),
      revocable: false,
      isChunked: true,
      parts: file.parts.length,
      linkRevokedAt: file.linkRevokedAt ?? null,
      file: {
        id: file.id,
        fileId: file.fileId,
        fileName: file.fileName,
        mimeType: file.mimeType,
        size: file.size,
        isPublic: file.isPublic,
        storageMode: file.storageMode ?? 'server',
      },
    })
  }

  const force = req.nextUrl.searchParams.get('force') === '1'
  const botToken = resolveFileBotToken(file)
  const botApiBaseUrl = resolveFileBotApiBaseUrl(file)
  if (force) {
    invalidateCachedFileUrl(file.telegramFileId, botToken, botApiBaseUrl)
  }

  const resolved = await getCachedTelegramDirectUrl(file.telegramFileId, botToken, botApiBaseUrl)
  if (!resolved) {
    return fail(
      'Could not resolve a download URL from Telegram.',
      502,
    )
  }

  const ttl = Math.min(DOWNLOAD_LINK_TTL_MS, Math.max(0, resolved.expiresAt - Date.now()))
  if (ttl <= 0) return fail('The Telegram URL expired before we could mint a link. Please try again.', 502)
  const expiresAt = Date.now() + ttl

  await logAction(user, 'file.link', undefined, `${file.fileName} (force=${force})`, 'api')

  return ok({
    url: resolved.url,
    proxyUrl,
    signedProxyUrl,
    signedExpiresAt: minted?.expiresAt ?? null,
    expiresAt,
    expiresInSec: Math.floor((expiresAt - Date.now()) / 1000),
    revocable: true,
    linkRevokedAt: file.linkRevokedAt ?? null,
    file: {
      id: file.id,
      fileId: file.fileId,
      fileName: file.fileName,
      mimeType: file.mimeType,
      size: file.size,
      isPublic: file.isPublic,
      storageMode: file.storageMode ?? 'server',
    },
  })
}
