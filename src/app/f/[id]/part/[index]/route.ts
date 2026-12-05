import { NextRequest } from 'next/server'

export const runtime = 'nodejs'
// One part is ≤ 4 MiB — a Telegram document fetch plus a small response.
export const maxDuration = 60

/**
 * GET /f/[id]/part/[index] — serve EXACTLY ONE chunk of a parts-mode blob.
 *
 * This is the byte endpoint the Option-2 manifest points at. Chunks are
 * fetched by the client in parallel and reassembled in the browser, so the
 * server only ever proxies one small immutable part per request instead of
 * streaming the whole file. The Telegram download URL (which embeds the bot
 * token) never leaves server memory.
 *
 * - Per-part strong ETag (the part's sha256, computed at upload) → the same
 *   chunk fetched twice (retry, another tab, a CDN) revalidates cheaply.
 * - Parts are immutable once the blob is finalized, so caching is safe.
 * - Access mirrors /f/[id] parts-mode: blob must be public + ready.
 */

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, If-None-Match, Content-Type',
  'Access-Control-Expose-Headers': 'Content-Length, ETag, Cache-Control',
  'Access-Control-Max-Age': '86400',
}

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS })
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string; index: string }> }) {
  const { id, index } = await params
  const partIndex = /^\d+$/.test(index) ? Number(index) : -1
  if (partIndex < 0) {
    return new Response('Invalid part index.', { status: 400, headers: { 'Content-Type': 'text/plain' } })
  }

  try {
    const { v5Configured } = await import('@/lib/v5/db')
    if (!v5Configured()) {
      return new Response('Part unavailable: parts storage is not configured.', {
        status: 501,
        headers: { 'Content-Type': 'text/plain' },
      })
    }
    const { loadBlobForServe, fetchPart } = await import('@/lib/v5/blob-parts')
    let manifest = await loadBlobForServe(id)
    if (!manifest) {
      // Same freshness dance as /f/[id] and the manifest route.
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
    const part = manifest.parts.find((p) => p.index === partIndex)
    if (!part) {
      return new Response('Part index out of range.', {
        status: 404,
        headers: { 'Content-Type': 'text/plain' },
      })
    }

    // Revalidation: a strong ETag per immutable part.
    const etag = part.checksum ? `"p-${part.checksum.slice(0, 32)}"` : `"p-${manifest.blobId}-${partIndex}-${part.bytes}"`
    const baseHeaders: Record<string, string> = {
      ...CORS_HEADERS,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(part.bytes),
      ETag: etag,
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    }
    const incoming = (req.headers.get('if-none-match') || '').trim()
    if (incoming && (incoming === '*' || incoming.split(',').map((t) => t.trim()).includes(etag))) {
      return new Response(null, { status: 304, headers: baseHeaders })
    }

    const buf = await fetchPart(part.fileId)
    if (!buf || buf.byteLength === 0) {
      return new Response('Part fetch failed (Telegram unavailable).', {
        status: 502,
        headers: { 'Content-Type': 'text/plain' },
      })
    }
    return new Response(new Uint8Array(buf), { status: 200, headers: baseHeaders })
  } catch {
    return new Response('Part unavailable.', { status: 502, headers: { 'Content-Type': 'text/plain' } })
  }
}
