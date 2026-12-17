import { getCachedFileDownloadUrl, downloadDocumentBytes } from '@/lib/telegram'
import {
  resolveFileBotToken,
  resolveFileBotApiBaseUrl,
  type FileRecord,
  type FilePartRef,
} from '@/lib/data-store'

function orderedParts(file: FileRecord): FilePartRef[] {
  if (!Array.isArray(file.parts) || file.parts.length === 0) return []
  return [...file.parts].sort((a, b) => a.index - b.index)
}

/**
 * Download the complete bytes of a stored FileRecord, supporting both
 * single-document records and multi-part chunked records.
 */
export async function downloadFileRecordBytes(file: FileRecord): Promise<Buffer | null> {
  const botToken = resolveFileBotToken(file)
  const parts = orderedParts(file)
  if (parts.length === 0) {
    return downloadDocumentBytes(file.telegramFileId, botToken, resolveFileBotApiBaseUrl(file))
  }
  const buffers: Buffer[] = []
  for (const part of parts) {
    const baseUrl = part.botApiBaseUrl ?? resolveFileBotApiBaseUrl(file)
    const buf = await downloadDocumentBytes(part.fileId, botToken, baseUrl)
    if (buf === null) return null
    buffers.push(buf)
  }
  return Buffer.concat(buffers)
}

export interface StreamFileOptions {
  rangeHeader?: string | null
  inline?: boolean
  asAttachment?: boolean
  cacheControl?: string
  extraHeaders?: Record<string, string>
}

/**
 * Stream a FileRecord (single-document or multi-part chunked) with HTTP Range
 * (206 Partial Content) support and zero full-file RAM buffering.
 */
export async function streamFileRecordResponse(
  file: FileRecord,
  opts: StreamFileOptions = {},
): Promise<Response | null> {
  const parts = orderedParts(file)
  const botToken = resolveFileBotToken(file)
  const fallbackBaseUrl = resolveFileBotApiBaseUrl(file)

  const safeName = encodeURIComponent(file.fileName).replace(/'/g, '%27')
  const disposition = opts.asAttachment ? 'attachment' : opts.inline ? 'inline' : 'attachment'

  const headers = new Headers()
  headers.set('Content-Type', file.mimeType || 'application/octet-stream')
  headers.set(
    'Content-Disposition',
    `${disposition}; filename="${safeName}"; filename*=UTF-8''${safeName}`,
  )
  headers.set('Accept-Ranges', 'bytes')
  headers.set('Cache-Control', opts.cacheControl ?? 'private, no-store')
  headers.set('X-File-Name', file.fileName)
  if (opts.extraHeaders) {
    for (const [k, v] of Object.entries(opts.extraHeaders)) headers.set(k, v)
  }

  // Legacy single-document file: proxy directly from Telegram URL (supports Range).
  if (parts.length === 0) {
    const resolved = await getCachedFileDownloadUrl(file.telegramFileId, botToken, fallbackBaseUrl)
    if (!resolved) return null
    const fetchHeaders: Record<string, string> = { 'User-Agent': 'OnyxBase-Files/1.0' }
    if (opts.rangeHeader) fetchHeaders.Range = opts.rangeHeader
    const upstream = await fetch(resolved.url, { headers: fetchHeaders })
    if (!upstream.ok || !upstream.body) return null
    const len =
      upstream.headers.get('content-length') ??
      (resolved.fileSize != null ? String(resolved.fileSize) : String(file.size))
    if (len) headers.set('Content-Length', len)
    const contentRange = upstream.headers.get('content-range')
    if (contentRange) headers.set('Content-Range', contentRange)
    return new Response(upstream.body as ReadableStream<Uint8Array>, {
      status: upstream.status === 206 ? 206 : 200,
      headers,
    })
  }

  // Multi-part file: resolve byte offsets cleanly with Range / 206 support.
  const totalSize = file.size > 0 ? file.size : parts.reduce((sum, p) => sum + p.bytes, 0)
  let start = 0
  let end = Math.max(0, totalSize - 1)
  let partial = false

  if (opts.rangeHeader && totalSize > 0) {
    const m = /^bytes=(\d*)-(\d*)\s*(?:,|$)/.exec(opts.rangeHeader.trim())
    if (m && (m[1] !== '' || m[2] !== '')) {
      if (m[1] === '') {
        const suffix = Math.min(parseInt(m[2], 10) || 0, totalSize)
        if (suffix <= 0) {
          headers.set('Content-Range', `bytes */${totalSize}`)
          return new Response(null, { status: 416, headers })
        }
        start = totalSize - suffix
        end = totalSize - 1
      } else {
        start = parseInt(m[1], 10)
        end = m[2] === '' ? totalSize - 1 : Math.min(parseInt(m[2], 10), totalSize - 1)
      }
      if (start > end || start >= totalSize) {
        headers.set('Content-Range', `bytes */${totalSize}`)
        return new Response(null, { status: 416, headers })
      }
      partial = true
    }
  }

  // Build cumulative part offset table.
  const ranges: Array<{ part: FilePartRef; offset: number; endOffset: number }> = []
  let offset = 0
  for (const part of parts) {
    const partLen = part.bytes > 0 ? part.bytes : (file.chunkSize ?? 4 * 1024 * 1024)
    ranges.push({ part, offset, endOffset: offset + partLen - 1 })
    offset += partLen
  }

  const length = totalSize > 0 ? end - start + 1 : 0
  headers.set('Content-Length', String(length))
  if (partial) {
    headers.set('Content-Range', `bytes ${start}-${end}/${totalSize}`)
  }

  const selected = ranges.filter((r) => r.endOffset >= start && r.offset <= end)
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (const item of selected) {
          const baseUrl = item.part.botApiBaseUrl ?? fallbackBaseUrl
          const resolved = await getCachedFileDownloadUrl(item.part.fileId, botToken, baseUrl)
          if (!resolved) {
            controller.error(new Error(`Part ${item.part.index} could not be resolved from storage.`))
            return
          }
          const sliceStart = Math.max(0, start - item.offset)
          const sliceEnd = Math.min(item.endOffset - item.offset, end - item.offset)
          const res = await fetch(resolved.url, { headers: { 'User-Agent': 'OnyxBase-Files/1.0' } })
          if (!res.ok || !res.body) {
            controller.error(new Error(`Part ${item.part.index} upstream HTTP ${res.status}.`))
            return
          }
          if (sliceStart === 0 && sliceEnd === item.endOffset - item.offset) {
            const reader = res.body.getReader()
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              if (value && value.byteLength > 0) controller.enqueue(value)
            }
          } else {
            const buf = Buffer.from(await res.arrayBuffer())
            const sub = buf.subarray(sliceStart, sliceEnd + 1)
            if (sub.byteLength > 0) controller.enqueue(new Uint8Array(sub))
          }
        }
        controller.close()
      } catch (err) {
        controller.error(err instanceof Error ? err : new Error(String(err)))
      }
    },
  })

  return new Response(stream, {
    status: partial ? 206 : 200,
    headers,
  })
}
