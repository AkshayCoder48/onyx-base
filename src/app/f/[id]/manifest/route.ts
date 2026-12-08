import { NextRequest } from 'next/server'

export const runtime = 'nodejs'
export const maxDuration = 30

/**
 * GET /f/[id]/manifest — the Option-2 "manifest file": one small JSON
 * document that IS the single reference link for a chunked Telegram-backed
 * file. A downloader (web page, script, or the /dl/[id] reassembly page)
 * fetches this manifest, pulls the chunk URLs in parallel, verifies each
 * part's sha256, concatenates the parts client-side into one Blob and saves
 * it as a single file — exactly one manifest round trip + N small parallel
 * chunk fetches, no server-side byte streaming of the whole file.
 *
 * The actual Telegram download URLs (which embed the bot token) are NEVER
 * exposed: each part is served through the /f/[id]/part/[index] proxy, so
 * the token stays in server-side memory only.
 *
 * Access: mirrors the /f/[id] parts-mode policy — the blob must be
 * `isPublic` and `status === 'ready'`. (Signed links for parts-mode blobs
 * are not part of the current contract; owners download through the same
 * public link.)
 */

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, If-None-Match, Content-Type',
  'Access-Control-Expose-Headers': 'ETag, Cache-Control',
  'Access-Control-Max-Age': '86400',
}

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS })
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  try {
    const { v5Configured } = await import('@/lib/v5/db')
    if (!v5Configured()) {
      return new Response('Manifest unavailable: parts storage is not configured.', {
        status: 501,
        headers: { 'Content-Type': 'text/plain' },
      })
    }
    const { loadBlobForServe } = await import('@/lib/v5/blob-parts')
    let manifest = await loadBlobForServe(id)
    if (!manifest) {
      // Cross-instance freshness, same as /f/[id]: the blob may have been
      // finalized on another instance after this one booted. One
      // rate-limited snapshot probe, then a final retry.
      try {
        const { ensureFreshness } = await import('@/lib/v5/sync')
        await ensureFreshness()
        manifest = await loadBlobForServe(id)
      } catch {
        /* fall through to the 404 */
      }
    }
    if (!manifest || !manifest.isPublic) {
      return new Response('File not found.', { status: 404, headers: { 'Content-Type': 'text/plain' } })
    }
    if (manifest.status !== 'ready' || !manifest.parts || manifest.parts.length === 0) {
      return new Response('File contents are not available yet.', {
        status: 409,
        headers: { 'Content-Type': 'text/plain' },
      })
    }

    const parts = [...manifest.parts].sort((a, b) => a.index - b.index)
    const etag = manifest.checksum
      ? `"m-${manifest.checksum.slice(0, 32)}"`
      : `"m-${manifest.blobId}-${manifest.totalChunks}"`

    const body = JSON.stringify({
      v: 1,
      assembly: 'client',
      blobId: manifest.blobId,
      filename: manifest.filename,
      mimeType: manifest.mimeType || 'application/octet-stream',
      size: manifest.size,
      chunkSize: manifest.chunkSize,
      totalChunks: manifest.totalChunks,
      checksum: manifest.checksum,
      parts: parts.map((p) => ({
        index: p.index,
        bytes: p.bytes,
        checksum: p.checksum ?? null,
        url: `/f/${id}/part/${p.index}`,
      })),
    })

    return new Response(body, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'application/json',
        ETag: etag,
        // Parts are immutable once finalized; the manifest itself is tiny.
        'Cache-Control': 'public, max-age=300',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  } catch {
    return new Response('Manifest unavailable.', { status: 502, headers: { 'Content-Type': 'text/plain' } })
  }
}
