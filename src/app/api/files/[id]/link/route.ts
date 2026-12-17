import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail, getPublicOrigin } from '@/lib/auth'
import { findFileByIdWithRehydrate, resolveFileBotToken, resolveFileBotApiBaseUrl } from '@/lib/data-store'
import {
  getCachedFileDownloadUrl,
  invalidateCachedFileUrl,
  getCachedTelegramDirectUrl,
} from '@/lib/telegram'
import { DOWNLOAD_LINK_TTL_MS, mintFreshDownloadToken } from '@/lib/download-token'
import { logAction } from '@/lib/kv'

export const runtime = 'nodejs'

/**
 * POST /api/files/[id]/link — mint a fresh download link for a file.
 *
 * Returns the TELEGRAM DIRECT URL (`https://api.telegram.org/file/bot<token>/<file_path>`)
 * as the primary `url` field — this is the raw cloud link pulled straight from
 * Telegram's `getFile` API. Telegram revokes this URL after ~1 hour.
 *
 * Auth: `Authorization: Bearer kv_live_…` (owner only).
 *
 * Anti-spam design (exactly as the user requested):
 *   1. The cached Telegram URL is reused for ~55 minutes (just under
 *      Telegram's 1-hour revocation). Within that window, repeated calls make
 *      ZERO Telegram API calls.
 *   2. A brand-new URL is fetched from Telegram ONLY when:
 *        - the cache is empty/stale, OR
 *        - the user passes `?force=1` (the "Refresh" button after expiry).
 *   3. The link is NEVER auto-refreshed. The user must tap the button again
 *      after the link expires.
 *
 * Query params:
 *   ?force=1  — bust the cache and pull a brand-new URL from Telegram.
 *
 * Response shape:
 *   {
 *     url:         "https://api.telegram.org/file/bot…/…",   // Telegram DIRECT
 *     proxyUrl:    "https://your-app/f/f_…",                  // signed proxy fallback
 *     expiresAt:   1735900000000,                             // epoch ms
 *     expiresInSec: 3300,
 *     revokedAble: true,
 *     file: { …file metadata }
 *   }
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const { id } = await params
  // Converged lookup: a file created seconds ago on another instance must
  // resolve here too (fresh manifest pull on miss) before a 404.
  const file = await findFileByIdWithRehydrate(user.dbUserId, user.userId, id)
  if (!file) return fail('File not found.', 404)

  const force = req.nextUrl.searchParams.get('force') === '1'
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

  // Multi-part chunked files cannot be downloaded from a single Telegram getFile
  // link — return the signed streaming proxy link that assembles all parts cleanly.
  if (Array.isArray(file.parts) && file.parts.length > 0) {
    const expiresAt = minted?.expiresAt ?? Date.now() + DOWNLOAD_LINK_TTL_MS
    await logAction(user, 'file.link', undefined, `${file.fileName} (chunked=${file.parts.length})`, 'dashboard')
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

  const botToken = resolveFileBotToken(file)
  const botApiBaseUrl = resolveFileBotApiBaseUrl(file)
  if (force) {
    invalidateCachedFileUrl(file.telegramFileId, botToken, botApiBaseUrl)
  }

  const resolved = await getCachedTelegramDirectUrl(file.telegramFileId, botToken, botApiBaseUrl)
  if (!resolved) {
    return fail(
      'Could not resolve a download URL from Telegram. The file may have been removed from the backing chat.',
      502,
    )
  }

  const ttl = Math.min(DOWNLOAD_LINK_TTL_MS, Math.max(0, resolved.expiresAt - Date.now()))
  if (ttl <= 0) {
    return fail('The Telegram download URL expired before we could mint a link. Please try again.', 502)
  }
  const expiresAt = Date.now() + ttl

  await logAction(user, 'file.link', undefined, `${file.fileName} (force=${force})`, 'dashboard')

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
