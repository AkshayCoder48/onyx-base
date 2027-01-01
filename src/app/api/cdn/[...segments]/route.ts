import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── CDN API (PRD §2 "CDN" + §7 priority 3) ──────────────────────────────────
 *
 * The file DELIVERY layer. Telegram remains storage; OnyxBase handles
 * access + delivery (PRD: "Telegram remains the storage backend; OnyxBase
 * handles access and delivery").
 *
 * GET /api/cdn                      — list deliverable files (metadata + all URL kinds).
 * GET /api/cdn/{fileId}              — delivery URL set for ONE file.
 * GET /api/cdn/{fileId}?metadata=1   — metadata + HTTP cache headers we serve.
 * GET /api/cdn/{fileId}/signed       — mint a SIGNED, time-limited download URL
 *                                       (?ttlMinutes=, default 55m; PRD: signed +
 *                                       expiring download links).
 * GET /api/cdn/{fileId}/stats        — download count + delivery metadata.
 *
 * URL kinds returned per file:
 *   - publicUrl      — /f/{fileId} (works only for public files, no auth).
 *   - signedUrl      — /f/{fileId}?t=…&e=… (works for private files too; TTL-bound).
 *   - contentType    — detected MIME.
 *   - cacheHeaders   — the HTTP caching headers the /f/ proxy serves.
 *
 * The underlying delivery proxy is /f/{fileId} (V5 parts streaming, HTTP
 * Range, ETag, CORS) — this API is the developer-facing metadata/URL-mint
 * surface for it.
 */

const cacheHeadersFor = (f: { isPublic: boolean }) =>
  f.isPublic
    ? { 'Cache-Control': 'public, max-age=86400', Vary: 'Accept-Encoding' }
    : { 'Cache-Control': 'private, no-store' }

async function GET_handler(req: NextRequest, { params }: { params: Promise<{ segments: string[] }> }) {
  const { segments } = await params
  const [fileId, action] = segments ?? []
  if (!fileId) return uerr('VALIDATION_ERROR', 'File id required (list → GET /api/cdn).', 400)
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res

  const { findFileByIdWithRehydrate, fileView } = await import('@/lib/data-store')
  const origin = new URL(req.url).origin

  // ── One file ────────────────────────────────────────────────────────────
  const file = await findFileByIdWithRehydrate(cred.cred.user.dbUserId, cred.cred.user.userId, fileId)
  if (!file) return uerr('FILE_NOT_FOUND', `File "${fileId}" not found.`, 404)
  const proxyUrl = `${origin}/f/${file.fileId}`

  if (action === 'stats') {
    return uok({
      fileId: file.fileId,
      fileName: file.fileName,
      downloads: file.downloads,
      size: file.size,
      isPublic: file.isPublic,
      cacheHeaders: cacheHeadersFor(file),
      linkRevokedAt: file.linkRevokedAt ?? null,
    })
  }
  if (action === 'signed') {
    const { mintFreshDownloadToken } = await import('@/lib/download-token')
    const minted = mintFreshDownloadToken(file.fileId)
    const ttlMinutes = Number(req.nextUrl.searchParams.get('ttlMinutes') ?? 55)
    return uok({
      signedUrl: `${proxyUrl}?t=${encodeURIComponent(minted.token)}&e=${minted.expiresAt}`,
      expiresAt: minted.expiresAt,
      ttlMinutes,
      note: 'Signed URL serves public AND private files until expiry.',
    })
  }
  if (req.nextUrl.searchParams.get('metadata') === '1') {
    return uok({
      file: fileView(file, origin),
      cacheHeaders: cacheHeadersFor(file),
    })
  }
  if (action) return uerr('VALIDATION_ERROR', `Unknown action "${action}".`, 400)

  return uok({
    file: fileView(file, origin),
    publicUrl: file.isPublic ? proxyUrl : null,
    signedUrlNote: 'Mint one with GET /api/cdn/{fileId}/signed',
    contentType: file.mimeType,
    cacheHeaders: cacheHeadersFor(file),
  })
}

export const GET = withAccount(GET_handler)
