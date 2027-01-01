import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import {
  findFileByPublicIdFresh,
  incrementFileDownload,
} from '@/lib/data-store'
import { verifyDownloadToken } from '@/lib/download-token'

export const runtime = 'nodejs'
// Downloads can take a while for large files; let the stream run up to 5 min.
export const maxDuration = 300

/**
 * CORS: these permanent file URLs are embedded/fetched cross-origin (e.g. the
 * RGE Hub app loads XML previews with Range requests, videos seek via
 * <video>). Public files get permissive CORS; the Expose-Headers list makes
 * 206/Content-Range/ETag readable by fetch() callers (XML viewer pagination).
 */
const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, If-None-Match, Content-Type',
  'Access-Control-Expose-Headers':
    'Content-Range, Content-Length, Accept-Ranges, ETag, Cache-Control, X-File-Name, Content-Disposition',
  'Access-Control-Max-Age': '86400',
}

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS })
}

/**
 * GET /f/[id] — the public file-to-link proxy.
 *
 * Three serving paths:
 *
 *   1. **V5 parts mode (permanent Telegram-backed storage)** — a ready public
 *      blob whose parts live as Telegram documents is streamed part-by-part
 *      with full HTTP Range support (206 + Content-Range), ETag and HEAD —
 *      video seeking, resumable downloads and partial XML previews all work
 *      against the ONE logical file. Chunking is invisible to the client.
 *
 *   2. **V5 single-PUT mode** — a ready public blob is served directly from
 *      V5 staging (authoritative instant path).
 *
 *   3. **V4 Telegram flow** — legacy files keep working unchanged.
 *
 * Access modes (paths 2/3):
 *   1. **Permanent public link** — `/f/<fileId>` with no query string.
 *   2. **Signed time-limited link** — `/f/<fileId>?t=<sig>&e=<expiresAt>`.
 *
 * In ALL modes the actual Telegram download URL is NEVER exposed to the end
 * user. Pass `?inline=1` to render inline in the browser instead of forcing
 * a download.
 */


/** Append CORS headers to any serving response (public files are embedded cross-origin). */
function withCors(res: Response): Response {
  if (res.status === 403 || res.status === 404) return res // errors stay as-is
  for (const [k, v] of Object.entries(CORS_HEADERS)) res.headers.set(k, v)
  return res
}

async function GET_handler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return withCors(await GETImpl(req, id))
}

async function GETImpl(req: NextRequest, id: string) {

  // Converged public lookup: a permanent link minted seconds ago on another
  // instance must not 404 here while the manifest converges. On a local miss
  // this pulls the fresh account index + rehydrates changed accounts
  // (bounded, best-effort) before falling through to 404.
  const file = await findFileByPublicIdFresh(id)
  if (!file) {
    return new Response('File not found.', { status: 404, headers: { 'Content-Type': 'text/plain' } })
  }

  // ─── Access control ──────────────────────────────────────────────────────
  const tokenParam = req.nextUrl.searchParams.get('t')
  let hasSignedAccess = false
  if (tokenParam) {
    // Guarded: getDownloadSecret() THROWS when the signing secret env is
    // unset (fail-closed by design) — an unguarded call here turned EVERY
    // /f/<id>?t=… request into a raw 500. Treat an unconfigured secret as
    // "no signed-token support" (invalid) instead of crashing the route.
    try {
      const { valid } = verifyDownloadToken(file.fileId, tokenParam)
      hasSignedAccess = valid
    } catch {
      hasSignedAccess = false
    }
  }

  if (!file.isPublic && !hasSignedAccess) {
    return new Response('This file is private. Tap "Get link" in the dashboard to mint a temporary download link.', {
      status: 403,
      headers: { 'Content-Type': 'text/plain' },
    })
  }

  // ─── Bucket policy (V2 object storage) ───────────────────────────────────
  // A PRIVATE bucket makes every file in it non-public even when the file row
  // says isPublic — a public bucket never overrides a private file. Signed
  // tokens remain valid for private-bucket files (presigned access).
  if (file.bucket) {
    try {
      const { listBuckets, effectiveFileIsPublic } = await import('@/lib/buckets')
      const { findUserByDbId } = await import('@/lib/data-store')
      const owner = findUserByDbId(file.userId)
      if (owner) {
        const ownerUser = { dbUserId: owner.id, userId: owner.userId, apiKeyId: '', apiKeyName: '', isAdmin: false } as import('@/lib/auth').AuthenticatedUser
        const privateBuckets = new Set((await listBuckets(ownerUser)).filter((b) => b.access === 'private').map((b) => b.name))
        if (!effectiveFileIsPublic(file, privateBuckets) && !hasSignedAccess) {
          return new Response('This file is in a private bucket. Use a signed link.', {
            status: 403,
            headers: { 'Content-Type': 'text/plain' },
          })
        }
      }
    } catch {
      // Bucket metadata unreadable (backend unreachable): fall back to the
      // file's own isPublic flag rather than failing the download outright.
    }
  }

  const { streamFileRecordResponse } = await import('@/lib/file-stream')
  const inline = req.nextUrl.searchParams.get('inline') === '1'
  const streamed = await streamFileRecordResponse(file, {
    rangeHeader: req.headers.get('range'),
    inline,
    asAttachment: !inline,
    cacheControl: file.isPublic && !hasSignedAccess ? 'public, max-age=300' : 'private, no-store',
  })
  if (!streamed) {
    return new Response('Could not resolve the file from Telegram. It may have been removed or is temporarily unreachable.', {
      status: 502,
      headers: { 'Content-Type': 'text/plain' },
    })
  }

  // Bump the download counter (fire-and-forget — never blocks the stream).
  incrementFileDownload(file.fileId)
  return streamed
}

/**
 * HEAD /f/[id] — headers only (Content-Length, Content-Type, Accept-Ranges,
 * ETag) without transferring bytes. Used by download managers and players to
 * probe a file before ranged retrieval.
 */
async function HEAD_handler(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  return withCors(await HEADImpl(req, id))
}

async function HEADImpl(req: NextRequest, id: string) {

  // Everything else: reuse GET semantics cheaply where possible.
  const probe = new NextRequest(new URL(req.url), { method: 'GET', headers: req.headers, body: null })
  const res = await GET(probe, { params: Promise.resolve({ id }) })
  const headers = new Headers()
  for (const key of ['content-type', 'content-length', 'content-disposition', 'accept-ranges', 'etag', 'cache-control', 'x-file-name']) {
    const v = res.headers.get(key)
    if (v) headers.set(key, v)
  }
  return new Response(null, { status: res.status, headers })
}

export const GET = withAccount(GET_handler)
export const HEAD = withAccount(HEAD_handler)
