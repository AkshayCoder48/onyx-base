/** Stream a stored file (single or multi-part) from Saved Messages with Range support. */
import { documentReader, downloadDocumentBytes } from '@/lib/mtproto/files'
import type { FileRecord, FilePartRef } from '@/lib/data-store'

function partsOf(file: FileRecord): FilePartRef[] {
  if (file.parts?.length) return [...file.parts].sort((a, b) => a.index - b.index)
  return [{ index: 0, fileId: file.telegramFileId, bytes: file.size }]
}

export async function downloadFileRecordBytes(file: FileRecord): Promise<Buffer | null> {
  const buffers: Buffer[] = []
  for (const part of partsOf(file)) {
    const buf = await downloadDocumentBytes(part.fileId)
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

export async function streamFileRecordResponse(file: FileRecord, opts: StreamFileOptions = {}): Promise<Response | null> {
  const parts = partsOf(file)
  const readers = parts.map((p) => documentReader(p.fileId))
  if (readers.some((r) => !r)) return null

  const safeName = encodeURIComponent(file.fileName).replace(/'/g, '%27')
  const headers = new Headers({
    'Content-Type': file.mimeType || 'application/octet-stream',
    'Content-Disposition': `${opts.asAttachment || !opts.inline ? 'attachment' : 'inline'}; filename="${safeName}"; filename*=UTF-8''${safeName}`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': opts.cacheControl ?? 'private, no-store',
    'X-File-Name': safeName,
    ...opts.extraHeaders,
  })

  const total = file.size
  let start = 0
  let end = total - 1
  let partial = false
  const m = /^bytes=(\d*)-(\d*)\s*(?:,|$)/.exec(opts.rangeHeader?.trim() ?? '')
  if (m && (m[1] || m[2])) {
    if (!m[1]) start = Math.max(0, total - Number(m[2]))
    else {
      start = Number(m[1])
      if (m[2]) end = Math.min(Number(m[2]), total - 1)
    }
    if (start > end || start >= total) {
      headers.set('Content-Range', `bytes */${total}`)
      return new Response(null, { status: 416, headers })
    }
    partial = true
    headers.set('Content-Range', `bytes ${start}-${end}/${total}`)
  }
  headers.set('Content-Length', String(end - start + 1))

  async function* bytes() {
    let offset = 0
    for (let i = 0; i < parts.length; i++) {
      const len = parts[i].bytes
      const from = Math.max(0, start - offset)
      const to = Math.min(len - 1, end - offset)
      if (from <= to) yield* readers[i]!(from, to)
      offset += len
    }
  }
  const iterator = bytes()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await iterator.next()
      if (done) controller.close()
      else controller.enqueue(new Uint8Array(value))
    },
    async cancel() {
      await iterator.return(undefined)
    },
  })
  return new Response(body, { status: partial ? 206 : 200, headers })
}
