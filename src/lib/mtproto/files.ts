/** File service: every file is a document in the owner's Saved Messages. */
import { gunzipSync, gzipSync } from 'node:zlib'
import { currentContext, requestContext } from './context'

export const MAX_UPLOAD_BYTES = 2000 * 1024 * 1024

export interface SentDocument {
  messageId: number
  fileId: string
  fileUniqueId: string
  fileName: string | null
  mimeType: string | null
  fileSize: number | null
}
export type SendDocumentResult = { ok: true; document: SentDocument } | { ok: false; error: string }

export function messageIdOf(fileId: string): number | null {
  const m = /^sm_(\d+)$/.exec(fileId || '')
  return m ? Number(m[1]) : null
}

export async function sendDocumentFile(payload: { file: Blob; fileName: string; mimeType: string; caption?: string }): Promise<SendDocumentResult> {
  try {
    const { account } = currentContext()
    const data = Buffer.from(await payload.file.arrayBuffer())
    const m = await account.transport.sendDoc(data, payload.fileName, (payload.caption ?? '#onyxfile').slice(0, 1024))
    return { ok: true, document: { messageId: m.id, fileId: `sm_${m.id}`, fileUniqueId: `sm_${m.id}`, fileName: payload.fileName, mimeType: payload.mimeType, fileSize: data.length } }
  } catch (err) {
    return { ok: false, error: `Telegram upload failed: ${err instanceof Error ? err.message : String(err)}` }
  }
}

export async function downloadDocumentBytes(fileId: string): Promise<Buffer | null> {
  const id = messageIdOf(fileId)
  if (!id) return null
  return currentContext().account.transport.download(id)
}

/** Lazy byte-range reader bound to the account active at call time. */
export function documentReader(fileId: string): ((start: number, end: number) => AsyncIterable<Buffer>) | null {
  const id = messageIdOf(fileId)
  const ctx = requestContext.getStore()
  if (!id || !ctx) return null
  const t = ctx.account.transport
  return (start, end) => t.stream(id, start, end)
}

export async function deleteTelegramMessage(messageId: number): Promise<boolean> {
  const ctx = requestContext.getStore()
  if (!ctx || !messageId) return false
  ctx.deferredDeletes.push(messageId)
  return true
}
export const deleteTelegramMessageQuiet = deleteTelegramMessage
export const deleteFileMessage = deleteTelegramMessage

export const effectiveUploadLimitBytes = () => MAX_UPLOAD_BYTES
export const lastThrottleInfo = (): { retryAfterSecs: number } | null => null
export const isTelegramConfigured = () => !!(process.env.TELEGRAM_API_ID && process.env.TELEGRAM_API_HASH)

/** Live round-trip to Telegram as the current account (if any). */
export async function pingTelegram() {
  const ctx = requestContext.getStore()
  const started = Date.now()
  if (!ctx) return { ok: isTelegramConfigured(), configured: isTelegramConfigured(), latencyMs: 0, transport: 'mtproto' as const }
  try {
    await ctx.account.conn.rpc('ping', (c) => c.getMe())
    return { ok: true, configured: true, latencyMs: Date.now() - started, transport: 'mtproto' as const }
  } catch (e) {
    return { ok: false, configured: true, latencyMs: Date.now() - started, transport: 'mtproto' as const, error: e instanceof Error ? e.message : 'unreachable' }
  }
}

export async function statDocument(fileId: string): Promise<{ fileSize: number | null } | null> {
  const id = messageIdOf(fileId)
  if (!id) return null
  const [m] = await currentContext().account.transport.get([id])
  return m?.hasDoc ? { fileSize: m.size ?? null } : null
}

export async function sendGzippedJsonDocument(json: string, fileName: string, caption: string): Promise<SentDocument | null> {
  const r = await sendDocumentFile({ file: new Blob([new Uint8Array(gzipSync(json))]), fileName, mimeType: 'application/gzip', caption })
  return r.ok ? r.document : null
}

export async function downloadJsonDocument(fileId: string): Promise<string | null> {
  const buf = await downloadDocumentBytes(fileId)
  if (!buf) return null
  return (buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf).toString('utf8')
}
