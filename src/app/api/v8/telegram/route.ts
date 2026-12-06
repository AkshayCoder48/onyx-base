import { NextRequest } from 'next/server'
import { authenticate } from '@/lib/auth'
import { sendBotText } from '@/lib/telegram'
import {
  findRecordAsync,
  upsertRecord,
  deleteRecord,
  listCollections,
  getStats,
  countFiles,
  countLogs,
  countRecords,
  ADMIN_DB_USER_ID,
} from '@/lib/data-store'
import { setKey, getKey, deleteKey, listKeys } from '@/lib/kv'
import type { AuthenticatedUser } from '@/lib/auth'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/v8/telegram — the V8 Fusion Telegram bot (webhook command
 * interface).
 *
 * The bot runs on the SAME V8 Fusion engine as the website: every command
 * resolves through the identical kv functions the REST API and the dashboard
 * use, so a /set made in Telegram is durable exactly like a dashboard write
 * and appears in the website's UI immediately (same engine, same pinned
 * index — the website's change-feed picks it up on its next poll).
 *
 * Security model:
 *   - Telegram signs every webhook request with the X-Telegram-Bot-Api-
 *     Secret-Token header when TELEGRAM_WEBHOOK_SECRET is configured
 *     (recommended: `scripts/set-telegram-webhook.mjs` sets it).
 *   - Commands are per-Chat bound to an account via /auth <API key>: the
 *     binding is a durable record in the system collection; EVERY command
 *     re-authenticates with the stored key (scopes, revocation and rate
 *     limits apply automatically).
 *   - Unbound chats get /help only — no data leaves the platform.
 *
 * Commands:
 *   /start, /help                          — command reference
 *   /auth <kv_live_…|onyxbase_…>           — bind this chat to an account
 *   /deauth                                — remove the binding
 *   /set <collection> <key> <value…>       — set (durable before the reply)
 *   /get <collection> <key>                — read one key
 *   /del <collection> <key>                — delete one key (durable)
 *   /list [collection]                     — list keys (first 30)
 *   /collections                           — collections + counts
 *   /stats                                 — account stats
 *   /files                                 — file storage summary
 *
 * The route ALWAYS answers 200 quickly (Telegram retries non-200s); command
 * work happens inline within the invocation (reads are instant from the
 * engine cache; writes wait the truthful durability gate).
 */

interface TgUpdate {
  update_id?: number
  message?: {
    message_id: number
    chat: { id: number }
    from?: { id: number; first_name?: string; username?: string }
    text?: string
  }
}

/** Binding collection in the SYSTEM account (chatId → API key). */
const BINDING_COLLECTION = '__telegram_bindings__'
const SYSTEM_DB = ADMIN_DB_USER_ID

// ─── Per-chat token bucket (5 commands / 15s — webhook flood guard) ─────────
const buckets = new Map<string, { tokens: number; at: number }>()
function allowCommand(chatId: string): boolean {
  const now = Date.now()
  const b = buckets.get(chatId) ?? { tokens: 5, at: now }
  // Refill 1 token / 3s.
  const refill = Math.floor((now - b.at) / 3000)
  if (refill > 0) {
    b.tokens = Math.min(5, b.tokens + refill)
    b.at = now
  }
  if (b.tokens <= 0) {
    buckets.set(chatId, b)
    return false
  }
  b.tokens--
  buckets.set(chatId, b)
  return true
}

const HELP = [
  'Onyx Base — V8 Fusion bot (same engine as the website).',
  '',
  '/auth <API key> — bind this chat to your account',
  '/deauth — remove the binding',
  '/set <collection> <key> <value> — write a key (durable)',
  '/get <collection> <key> — read a key',
  '/del <collection> <key> — delete a key (durable)',
  '/list [collection] — list keys',
  '/collections — your collections',
  '/stats — account stats',
  '/files — file storage summary',
  '',
  'Bind first with /auth using a kv_live_… (or onyxbase_…) key from the dashboard.',
].join('\n')

async function getBinding(chatId: string): Promise<string | null> {
  const rec = await findRecordAsync(SYSTEM_DB, BINDING_COLLECTION, String(chatId))
  if (!rec) return null
  try {
    const parsed = JSON.parse(rec.value) as { apiKey?: string }
    return typeof parsed.apiKey === 'string' ? parsed.apiKey : null
  } catch {
    return null
  }
}

async function setBinding(chatId: string, apiKey: string): Promise<void> {
  upsertRecord(SYSTEM_DB, '__system__', {
    collection: BINDING_COLLECTION,
    key: String(chatId),
    value: JSON.stringify({ apiKey, boundAt: new Date().toISOString() }),
    valueType: 'json',
  })
  // upsertRecord schedules the account sync internally (debounced flush).
}

async function clearBinding(chatId: string): Promise<void> {
  deleteRecord(SYSTEM_DB, BINDING_COLLECTION, String(chatId))
  // deleteRecord schedules the account sync internally (debounced flush).
}

export async function POST(req: NextRequest) {
  // 1. Secret token check (when configured).
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET
  if (secret && req.headers.get('x-telegram-bot-api-secret-token') !== secret) {
    return new Response(null, { status: 403 })
  }

  let update: TgUpdate
  try {
    update = (await req.json()) as TgUpdate
  } catch {
    return new Response(null, { status: 200 }) // malformed body — drop it
  }
  const msg = update.message
  if (!msg || !msg.text) return new Response(null, { status: 200 })

  const chatId = String(msg.chat.id)
  const reply = (text: string) =>
    sendBotText(chatId, text, msg.message_id).catch(() => null)

  if (!allowCommand(chatId)) {
    void reply('Rate limit: wait a moment between commands.')
    return new Response(null, { status: 200 })
  }

  const text = msg.text.trim()
  const space = text.indexOf(' ')
  const cmd = (space === -1 ? text : text.slice(0, space)).toLowerCase()
  const rest = space === -1 ? '' : text.slice(space + 1).trim()

  try {
    // ── Public commands ────────────────────────────────────────────────────
    if (cmd === '/start' || cmd === '/help' || cmd === 'start' || cmd === 'help') {
      void reply(HELP)
      return new Response(null, { status: 200 })
    }

    if (cmd === '/auth' || cmd === 'auth') {
      const apiKey = rest.split(/\s+/)[0] ?? ''
      if (!apiKey) {
        void reply('Usage: /auth <API key>')
        return new Response(null, { status: 200 })
      }
      try {
        const authed = await authenticate(`Bearer ${apiKey}`)
        if (!authed) throw new Error('key rejected')
        await setBinding(chatId, apiKey)
        void reply(`Bound to account ${authed.userId}. You can now use /set /get /del /list /stats.`)
      } catch {
        void reply('That key was not accepted (unknown, revoked or expired).')
      }
      return new Response(null, { status: 200 })
    }

    if (cmd === '/deauth' || cmd === 'deauth') {
      await clearBinding(chatId)
      void reply('Binding removed.')
      return new Response(null, { status: 200 })
    }

    // ── Account commands: re-authenticate with the bound key every time. ──
    const boundKey = await getBinding(chatId)
    if (!boundKey) {
      void reply('Not bound. Use /auth <API key> first (see /help).')
      return new Response(null, { status: 200 })
    }
    let user: AuthenticatedUser
    try {
      const authed = await authenticate(`Bearer ${boundKey}`)
      if (!authed) throw new Error('key rejected')
      user = authed
    } catch {
      void reply('The bound key is no longer valid. Re-authenticate with /auth <API key>.')
      return new Response(null, { status: 200 })
    }

    if (cmd === '/set' || cmd === 'set') {
      const parts = rest.split(/\s+/)
      const [collection, key, ...valueParts] = parts
      const value = valueParts.join(' ')
      if (!collection || !key || !value) {
        void reply('Usage: /set <collection> <key> <value>')
        return new Response(null, { status: 200 })
      }
      const result = await setKey(user, { collection, key, raw: value, source: 'telegram' })
      void reply(
        result.durable
          ? `Set ${collection}/${key} (durable, ${result.syncMs ?? 0}ms). Visible in the website immediately.`
          : `Set ${collection}/${key} is NOT yet durable (storage throttled — retry shortly).`,
      )
      return new Response(null, { status: 200 })
    }

    if (cmd === '/get' || cmd === 'get') {
      const [collection, key] = rest.split(/\s+/)
      if (!collection || !key) {
        void reply('Usage: /get <collection> <key>')
        return new Response(null, { status: 200 })
      }
      const rec = await getKey(user, key, collection)
      void reply(rec ? `${collection}/${key} = ${String(rec.value)}`.slice(0, 3500) : `No key ${collection}/${key}.`)
      return new Response(null, { status: 200 })
    }

    if (cmd === '/del' || cmd === 'del') {
      const [collection, key] = rest.split(/\s+/)
      if (!collection || !key) {
        void reply('Usage: /del <collection> <key>')
        return new Response(null, { status: 200 })
      }
      const r = await deleteKey(user, key, collection, 'telegram')
      void reply(r.removed ? `Deleted ${collection}/${key}${r.durable ? ' (durable)' : ' (pending durability)'}.` : `No key ${collection}/${key}.`)
      return new Response(null, { status: 200 })
    }

    if (cmd === '/list' || cmd === 'list') {
      const collection = rest.split(/\s+/)[0] || undefined
      const records = await listKeys(user, collection)
      if (records.length === 0) {
        void reply(collection ? `No keys in ${collection}.` : 'No keys yet.')
        return new Response(null, { status: 200 })
      }
      const lines = records.slice(0, 30).map((r) => `${r.collection}/${r.key}`)
      const more = records.length > 30 ? `\n… +${records.length - 30} more` : ''
      void reply(`${records.length} key(s):\n${lines.join('\n')}${more}`)
      return new Response(null, { status: 200 })
    }

    if (cmd === '/collections' || cmd === 'collections') {
      const cols = listCollections(user.dbUserId)
      void reply(cols.length ? cols.map((c) => `${c.name} (${c.records})`).join('\n') : 'No collections yet.')
      return new Response(null, { status: 200 })
    }

    if (cmd === '/stats' || cmd === 'stats') {
      const stats = getStats(user.dbUserId)
      const files = countFiles(user.dbUserId)
      void reply(
        `Records: ${stats.records}\nCollections: ${stats.collections}\nStorage: ${(stats.storageBytes / 1024).toFixed(1)} KB\nFiles: ${files.count} (${(files.bytes / 1024 / 1024).toFixed(1)} MB)\nLogs: ${countLogs(user.dbUserId)}`,
      )
      return new Response(null, { status: 200 })
    }

    if (cmd === '/files' || cmd === 'files') {
      const files = countFiles(user.dbUserId)
      const total = countRecords(user.dbUserId)
      void reply(
        `Files: ${files.count} (${(files.bytes / 1024 / 1024).toFixed(1)} MB across Telegram storage)\nKV records: ${total}. Uploads have no practical size limit — chunked client-side, manifest-based.`,
      )
      return new Response(null, { status: 200 })
    }

    void reply('Unknown command. See /help.')
    return new Response(null, { status: 200 })
  } catch (err) {
    console.error('[v8/telegram] command error:', err)
    void reply('Command failed — the storage backend may be momentarily busy. Try again.')
    return new Response(null, { status: 200 })
  }
}

// GET: small info endpoint (lets operators verify the webhook is wired).
export async function GET() {
  return Response.json({
    ok: true,
    endpoint: 'v8-telegram-webhook',
    secretConfigured: Boolean(process.env.TELEGRAM_WEBHOOK_SECRET),
    commands: ['/start', '/help', '/auth', '/deauth', '/set', '/get', '/del', '/list', '/collections', '/stats', '/files'],
  })
}
