/** Download links are served by OnyxBase (/f/<id>); Telegram has no public URL for Saved Messages. */
import { NextRequest } from 'next/server'
import { authenticateOrRespond, fail, getPublicOrigin, ok } from '@/lib/auth'
import { findFileById, rotateFilePublicId, type FileRecord } from '@/lib/data-store'
import { mintFreshDownloadToken, DOWNLOAD_LINK_TTL_MS } from '@/lib/download-token'

function linkPayload(req: NextRequest, file: FileRecord) {
  const proxyUrl = `${getPublicOrigin(req)}/f/${file.fileId}`
  let minted: { token: string; expiresAt: number } | null = null
  try {
    minted = mintFreshDownloadToken(file.fileId)
  } catch {
    minted = null
  }
  const signedProxyUrl = minted ? `${proxyUrl}?t=${encodeURIComponent(minted.token)}&e=${minted.expiresAt}` : proxyUrl
  const expiresAt = minted?.expiresAt ?? Date.now() + DOWNLOAD_LINK_TTL_MS
  return {
    url: file.isPublic ? proxyUrl : signedProxyUrl,
    proxyUrl,
    signedProxyUrl,
    signedExpiresAt: minted?.expiresAt ?? null,
    expiresAt,
    expiresInSec: Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)),
    revocable: true,
    isChunked: !!file.parts?.length,
    parts: file.parts?.length ?? 1,
    linkRevokedAt: file.linkRevokedAt ?? null,
    file: { id: file.id, fileId: file.fileId, fileName: file.fileName, mimeType: file.mimeType, size: file.size, isPublic: file.isPublic, storageMode: 'server' as const },
  }
}

export async function fileLink(req: NextRequest, id: string) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const file = findFileById(auth.user.dbUserId, id)
  if (!file) return fail('File not found.', 404)
  return ok(linkPayload(req, file))
}

export async function fileRevoke(req: NextRequest, id: string) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const file = rotateFilePublicId(auth.user.dbUserId, id)
  if (!file) return fail('File not found.', 404)
  return ok({ revoked: true, message: 'All previous links to this file are now dead.', ...linkPayload(req, file) })
}
