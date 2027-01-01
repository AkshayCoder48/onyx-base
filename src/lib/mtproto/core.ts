/**
 * V10 MTProto core — the ONLY place that talks to Telegram.
 * Connection pool, session handling, request scheduler, flood-wait, retries,
 * timeouts and metrics.
 */
import crypto from 'node:crypto'
import bigInt from 'big-integer'
import { TelegramClient, Api } from 'telegram/index.js'
import { StringSession } from 'telegram/sessions/index.js'
import { AuthKey } from 'telegram/crypto/AuthKey.js'
import { CustomFile } from 'telegram/client/uploads.js'
import { LogLevel } from 'telegram/extensions/Logger.js'
import type { SavedMsg, Transport } from './transport'

export function apiCredentials(): { apiId: number; apiHash: string } {
  const apiId = Number(process.env.TELEGRAM_API_ID)
  const apiHash = process.env.TELEGRAM_API_HASH || ''
  if (!apiId || !apiHash) throw new Error('TELEGRAM_API_ID and TELEGRAM_API_HASH must be set.')
  return { apiId, apiHash }
}

export class FloodWaitError extends Error {
  constructor(public seconds: number) {
    super(`Telegram flood wait: retry in ${seconds}s.`)
  }
}
export class SessionRevokedError extends Error {
  constructor() {
    super('Telegram session is no longer authorized. Sign in again.')
  }
}

// ── metrics ──────────────────────────────────────────────────────────────
interface Metrics {
  rpc: number
  errors: number
  floodWaits: number
  totalMs: number
  byLabel: Record<string, { n: number; ms: number }>
  recentErrors: { at: string; label: string; error: string }[]
}
const g = globalThis as unknown as { __mtMetrics?: Metrics; __mtPool?: Map<string, Connection> }
export const metrics: Metrics = (g.__mtMetrics ??= { rpc: 0, errors: 0, floodWaits: 0, totalMs: 0, byLabel: {}, recentErrors: [] })

function recordError(label: string, error: string) {
  metrics.errors++
  metrics.recentErrors.unshift({ at: new Date().toISOString(), label, error: error.slice(0, 200) })
  metrics.recentErrors.length = Math.min(metrics.recentErrors.length, 50)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout>
  return Promise.race([
    p,
    new Promise<never>((_, rej) => {
      t = setTimeout(() => rej(new Error('TIMEOUT')), ms)
    }),
  ]).finally(() => clearTimeout(t))
}

// ── client construction ──────────────────────────────────────────────────
const DC_IPS: Record<number, string> = {
  1: '149.154.175.53',
  2: '149.154.167.51',
  3: '149.154.175.100',
  4: '149.154.167.91',
  5: '91.108.56.130',
}

export async function newClient(dc?: number, authKey?: Buffer): Promise<TelegramClient> {
  const { apiId, apiHash } = apiCredentials()
  const session = new StringSession('')
  if (dc && authKey && authKey.length) {
    session.setDC(dc, DC_IPS[dc] ?? DC_IPS[2], 443)
    const key = new AuthKey()
    await key.setKey(authKey)
    session.setAuthKey(key)
  }
  const client = new TelegramClient(session, apiId, apiHash, {
    connectionRetries: 3,
    requestRetries: 2,
    floodSleepThreshold: 0,
    autoReconnect: true,
    deviceModel: 'OnyxBase V10 Supreme',
    appVersion: '10.0.0',
    systemVersion: 'server',
  })
  client.setLogLevel(LogLevel.NONE) // never log auth material
  client.setParseMode(undefined)
  await withTimeout(client.connect(), 20_000)
  return client
}

export function exportSession(client: TelegramClient): { dc: number; authKey: Buffer } {
  const s = client.session as StringSession
  const key = s.getAuthKey()?.getKey()
  if (!key) throw new Error('No auth key on session.')
  return { dc: s.dcId, authKey: Buffer.from(key) }
}

// ── pooled, scheduled connection ─────────────────────────────────────────
export interface Me {
  id: string
  phone: string
  firstName: string
  lastName: string
  username: string | null
}

const MAX_CONCURRENT = 6
const FLOOD_INLINE_LIMIT_S = 20

export class Connection {
  private client: TelegramClient | null = null
  private connecting: Promise<TelegramClient> | null = null
  private active = 0
  private queue: (() => void)[] = []
  lastUsed = Date.now()
  me: Me | null = null
  meAt = 0

  constructor(
    public readonly dc: number,
    private readonly authKey: Buffer,
  ) {}

  private async ready(): Promise<TelegramClient> {
    if (this.client?.connected) return this.client
    this.connecting ??= (async () => {
      if (this.client) {
        await withTimeout(this.client.connect(), 20_000)
        return this.client
      }
      return (this.client = await newClient(this.dc, this.authKey))
    })().finally(() => {
      this.connecting = null
    })
    return this.connecting
  }

  /** Every Telegram request goes through here. */
  async rpc<T>(label: string, fn: (c: TelegramClient) => Promise<T>, opts: { idempotent?: boolean; timeoutMs?: number } = {}): Promise<T> {
    const idempotent = opts.idempotent ?? true
    if (this.active >= MAX_CONCURRENT) await new Promise<void>((r) => this.queue.push(r))
    else this.active++
    const started = Date.now()
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const client = await this.ready()
          return await withTimeout(fn(client), opts.timeoutMs ?? 30_000)
        } catch (e) {
          const err = e as { seconds?: number; errorMessage?: string; message?: string }
          const msg = err.errorMessage || err.message || String(e)
          if (typeof err.seconds === 'number' && /FLOOD|SLOWMODE|wait of/i.test(msg)) {
            metrics.floodWaits++
            if (err.seconds <= FLOOD_INLINE_LIMIT_S && attempt < 3) {
              await sleep((err.seconds + 1) * 1000)
              continue
            }
            throw new FloodWaitError(err.seconds)
          }
          if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/.test(msg)) {
            await this.close()
            throw new SessionRevokedError()
          }
          const transient = /TIMEOUT|ECONN|ETIMEDOUT|EPIPE|not connected|disconnected|RPC_CALL_FAIL|^-503|Timeout/i.test(msg)
          if (transient && idempotent && attempt < 3) {
            await sleep(300 * 2 ** attempt)
            continue
          }
          recordError(label, msg)
          throw e
        }
      }
    } finally {
      const ms = Date.now() - started
      metrics.rpc++
      metrics.totalMs += ms
      const l = (metrics.byLabel[label] ??= { n: 0, ms: 0 })
      l.n++
      l.ms += ms
      this.lastUsed = Date.now()
      const next = this.queue.shift()
      if (next) next()
      else this.active--
    }
  }

  async getMe(maxAgeMs = 5 * 60_000): Promise<Me> {
    if (this.me && Date.now() - this.meAt < maxAgeMs) return this.me
    const u = (await this.rpc('getMe', (c) => c.getMe())) as Api.User
    this.meAt = Date.now()
    return (this.me = {
      id: String(u.id),
      phone: u.phone ? `+${u.phone.replace(/\D/g, '')}` : '',
      firstName: u.firstName ?? '',
      lastName: u.lastName ?? '',
      username: u.username ?? null,
    })
  }

  async close() {
    const c = this.client
    this.client = null
    if (c) await c.destroy().catch(() => {})
  }
}

const pool: Map<string, Connection> = (g.__mtPool ??= new Map())
const IDLE_MS = 10 * 60_000

export function connectionId(authKey: Buffer): string {
  return crypto.createHash('sha256').update(authKey).digest('hex').slice(0, 24)
}

export function getConnection(dc: number, authKey: Buffer): Connection {
  const id = connectionId(authKey)
  for (const [k, c] of pool) {
    if (k !== id && Date.now() - c.lastUsed > IDLE_MS) {
      pool.delete(k)
      void c.close()
    }
  }
  let c = pool.get(id)
  if (!c) pool.set(id, (c = new Connection(dc, authKey)))
  return c
}

export function dropConnection(authKey: Buffer) {
  const id = connectionId(authKey)
  const c = pool.get(id)
  pool.delete(id)
  if (c) void c.close()
}

export function poolSize() {
  return pool.size
}

// ── Saved Messages transport ─────────────────────────────────────────────
function toSaved(m: Api.Message | undefined): SavedMsg | null {
  if (!m || !(m instanceof Api.Message)) return null
  const doc = m.media instanceof Api.MessageMediaDocument && m.media.document instanceof Api.Document ? m.media.document : null
  return { id: m.id, text: m.message ?? '', hasDoc: !!doc, size: doc ? Number(doc.size) : undefined }
}
const list = (ms: Api.Message[]) => ms.map((m) => toSaved(m)).filter(Boolean) as SavedMsg[]
const file = (data: Buffer, name: string) => new CustomFile(name, data.length, '', data)
const UPLOAD_TIMEOUT = 240_000

export function savedMessagesTransport(conn: Connection): Transport {
  const message = async (id: number) =>
    (await conn.rpc('getMessages', (c) => c.getMessages('me', { ids: [id] })))[0]
  const editable = async (p: Promise<unknown>) => {
    try {
      await p
      return true
    } catch (e) {
      const msg = (e as { errorMessage?: string }).errorMessage || ''
      if (msg === 'MESSAGE_NOT_MODIFIED') return true
      if (/MESSAGE_ID_INVALID|MESSAGE_EDIT_TIME_EXPIRED|MESSAGE_AUTHOR_REQUIRED/.test(msg)) return false
      throw e
    }
  }
  return {
    async send(text) {
      const m = await conn.rpc('sendMessage', (c) => c.sendMessage('me', { message: text, linkPreview: false, silent: true }), { idempotent: false })
      return toSaved(m)!
    },
    async sendDoc(data, name, caption) {
      const m = await conn.rpc('sendFile', (c) => c.sendFile('me', { file: file(data, name), caption, forceDocument: true, silent: true, workers: 4 }), { idempotent: false, timeoutMs: UPLOAD_TIMEOUT })
      return toSaved(m)!
    },
    edit: (id, text) => editable(conn.rpc('editMessage', (c) => c.editMessage('me', { message: id, text, linkPreview: false }))),
    editDoc: (id, data, name, caption) =>
      editable(conn.rpc('editMedia', (c) => c.editMessage('me', { message: id, text: caption, file: file(data, name) }), { timeoutMs: UPLOAD_TIMEOUT })),
    async get(ids) {
      if (!ids.length) return []
      const ms = await conn.rpc('getMessages', (c) => c.getMessages('me', { ids }))
      const byId = new Map(list(ms as Api.Message[]).map((m) => [m.id, m]))
      return ids.map((id) => byId.get(id) ?? null)
    },
    async pinned() {
      return list(await conn.rpc('searchPinned', (c) => c.getMessages('me', { filter: new Api.InputMessagesFilterPinned(), limit: 20 })))
    },
    async search(query, offsetId, limit) {
      return list(await conn.rpc('search', (c) => c.getMessages('me', { search: query, offsetId, limit })))
    },
    async after(minId, limit) {
      return list(await conn.rpc('history', (c) => c.getMessages('me', { minId, limit }))).sort((a, b) => a.id - b.id)
    },
    async pin(id) {
      await conn.rpc('pin', (c) => c.pinMessage('me', id))
    },
    async del(ids) {
      for (let i = 0; i < ids.length; i += 100) {
        await conn.rpc('delete', (c) => c.deleteMessages('me', ids.slice(i, i + 100), { revoke: true }))
      }
    },
    async download(id) {
      const m = await message(id)
      if (!m?.media) return null
      const buf = await conn.rpc('download', (c) => c.downloadMedia(m, {}), { timeoutMs: UPLOAD_TIMEOUT })
      return Buffer.isBuffer(buf) ? buf : null
    },
    async *stream(id, start, end) {
      const m = await message(id)
      if (!m?.media) throw new Error(`Saved Message ${id} has no file.`)
      const CHUNK = 512 * 1024
      let pos = start - (start % CHUNK)
      while (pos <= end) {
        const offset = pos
        const chunk = await conn.rpc('downloadChunk', async (c) => {
          for await (const part of c.iterDownload({ file: m.media!, offset: bigInt(offset), requestSize: CHUNK, limit: 1 })) {
            return Buffer.from(part)
          }
          return Buffer.alloc(0)
        })
        if (!chunk.length) return
        const from = Math.max(0, start - pos)
        const to = Math.min(chunk.length, end - pos + 1)
        if (to > from) yield chunk.subarray(from, to)
        if (chunk.length < CHUNK) return
        pos += CHUNK
      }
    },
  }
}
