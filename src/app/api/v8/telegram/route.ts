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
  'Developer database commands:',
  '/search <text|#tag> [collection] — key/value/tag search',
  '/ttl <collection> <key> <minutes> <value> — set with expiry',
  '/history <collection> <key> — version history',
  '/restore <collection> <key> <#> — restore a version',
  '/backup — snapshot the whole account (durable)',
  '/backups — list snapshots',
  '/restorebackup <id> [replace] — restore a snapshot',
  '/sweep — remove expired keys',
  '/tokens — share tokens + status + usage',
  '/revoke <prefix> — revoke a share token instantly',
  '',
  'Knowledge (Recall):',
  '/spaces — list knowledge spaces',
  '/addknowledge <space> <text…> — add a text document to a space',
  '/searchknowledge <space> <query…> — search indexed knowledge',
  '/knowledgeinfo <space> — space stats (docs, chunks, mode)',
  '',
  'Fusion tools:',
  '/paste <title> | <content> — save a snippet',
  '/vault — list sealed secrets (masked)',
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

    // ── V3 developer database commands ──────────────────────────────────

    if (cmd === '/search' || cmd === 'search') {
      if (!rest) {
        void reply('Usage: /search <text> [collection] — or /search #<tag> for tag search')
        return new Response(null, { status: 200 })
      }
      const { searchKeys } = await import('@/lib/db-features')
      const tagMatch = /^#([\w-]+)/.exec(rest)
      const parts = rest.replace(/^#([\w-]+)/, '').trim().split(/\s+/)
      const hits = await searchKeys(user, {
        query: tagMatch ? '' : parts[0] ?? '',
        tag: tagMatch ? tagMatch[1] : '',
        collection: (tagMatch ? parts[0] : parts[1]) || undefined,
        limit: 20,
      })
      if (hits.length === 0) {
        void reply(`No matches for "${rest}".`)
        return new Response(null, { status: 200 })
      }
      const lines = hits.map((h) => `${h.collection}/${h.key} · ${h.valueType}${h.tags?.length ? ` #${h.tags.join(' #')}` : ''}`)
      void reply(`${hits.length} match(es):\n${lines.join('\n')}`)
      return new Response(null, { status: 200 })
    }

    if (cmd === '/ttl' || cmd === 'ttl') {
      const parts = rest.split(/\s+/)
      const [collection, key, minutes, ...valueParts] = parts
      const value = valueParts.join(' ')
      if (!collection || !key || !value) {
        void reply('Usage: /ttl <collection> <key> <minutes> <value…> — set with expiry')
        return new Response(null, { status: 200 })
      }
      const result = await setKey(user, {
        collection,
        key,
        raw: value,
        source: 'telegram',
        ttlMinutes: Number(minutes) > 0 ? Number(minutes) : null,
      })
      void reply(
        result.durable
          ? `Set ${collection}/${key} (durable, expires in ${minutes}m).`
          : `Set ${collection}/${key} — durability pending.`,
      )
      return new Response(null, { status: 200 })
    }

    if (cmd === '/history' || cmd === 'history') {
      const [collection, key] = rest.split(/\s+/)
      if (!collection || !key) {
        void reply('Usage: /history <collection> <key> — last 10 versions')
        return new Response(null, { status: 200 })
      }
      const { listHistory } = await import('@/lib/db-features')
      const versions = await listHistory(user, collection, key)
      if (versions.length === 0) {
        void reply(`No version history for ${collection}/${key} (it never changed or is new).`)
        return new Response(null, { status: 200 })
      }
      const lines = versions.map((v, i) => {
        let shown = v.value
        try {
          const parsed = JSON.parse(v.value)
          shown = typeof parsed === 'string' ? parsed : JSON.stringify(parsed)
        } catch { /* raw */ }
        return `#${i} · ${String(shown).slice(0, 60)} · ${v.savedAt.slice(0, 19)}`
      })
      void reply(`${versions.length} version(s) of ${collection}/${key}:\n${lines.join('\n')}\nRestore: /restore ${collection} ${key} <#>`)
      return new Response(null, { status: 200 })
    }

    if (cmd === '/restore' || cmd === 'restore') {
      const [collection, key, idx] = rest.split(/\s+/)
      if (!collection || !key || idx === undefined) {
        void reply('Usage: /restore <collection> <key> <version#>')
        return new Response(null, { status: 200 })
      }
      const { restoreHistoryVersion } = await import('@/lib/db-features')
      try {
        const r = await restoreHistoryVersion(user, collection, key, Number(idx.replace('#', '')), 'telegram')
        void reply(`Restored ${collection}/${key} to version ${idx}${r.durable ? ' (durable)' : ' (pending durability)'}.`)
      } catch (err) {
        void reply(err instanceof Error ? err.message : 'Restore failed.')
      }
      return new Response(null, { status: 200 })
    }

    if (cmd === '/backup' || cmd === 'backup') {
      const { createBackup } = await import('@/lib/db-features')
      try {
        const { backup, durable } = await createBackup(user)
        void reply(
          `Backup ${backup.id} created — ${backup.keys} keys (${(backup.bytes / 1024).toFixed(1)} KB)${durable ? ', durable' : ', durability pending'}.\nRestore with /restorebackup ${backup.id}`,
        )
      } catch (err) {
        void reply(err instanceof Error ? `Backup failed: ${err.message}` : 'Backup failed.')
      }
      return new Response(null, { status: 200 })
    }

    if (cmd === '/backups' || cmd === 'backups') {
      const { listBackups } = await import('@/lib/db-features')
      const backups = await listBackups(user)
      if (backups.length === 0) {
        void reply('No backups yet — create one with /backup.')
        return new Response(null, { status: 200 })
      }
      const lines = backups.slice(0, 10).map(
        (b) => `${b.id} · ${b.keys} keys · ${(b.bytes / 1024).toFixed(0)}KB · ${b.createdAt.slice(0, 19)}`,
      )
      void reply(`${backups.length} backup(s) (newest 10):\n${lines.join('\n')}\nRestore: /restorebackup <id>`)
      return new Response(null, { status: 200 })
    }

    if (cmd === '/restorebackup' || cmd === 'restorebackup') {
      const [id, mode] = rest.split(/\s+/)
      if (!id) {
        void reply('Usage: /restorebackup <id> [replace] — merge is default')
        return new Response(null, { status: 200 })
      }
      const { restoreBackup } = await import('@/lib/db-features')
      try {
        const r = await restoreBackup(user, id, { mode: mode === 'replace' ? 'replace' : 'merge' })
        void reply(
          `Restored ${r.restored} keys (${r.skipped} identical, ${r.deleted} removed by replace)${r.durable ? ', durable' : ', durability pending'}.`,
        )
      } catch (err) {
        void reply(err instanceof Error ? err.message : 'Restore failed.')
      }
      return new Response(null, { status: 200 })
    }

    if (cmd === '/sweep' || cmd === 'sweep') {
      const { sweepExpiredRecords } = await import('@/lib/db-features')
      const r = await sweepExpiredRecords(user)
      void reply(`Sweep: ${r.swept} expired key(s) removed (${r.scanned} scanned)${r.durable ? ', durable' : ', pending'}.`)
      return new Response(null, { status: 200 })
    }

    if (cmd === '/tokens' || cmd === 'tokens') {
      const { listShareTokens, shareTokenStatus, publicShareTokenView } = await import('@/lib/data-store')
      const tokens = listShareTokens(user.dbUserId)
      if (tokens.length === 0) {
        void reply('No share tokens. Create one from the dashboard (Share Tokens) or via the API.')
        return new Response(null, { status: 200 })
      }
      const lines = tokens.slice(0, 20).map((t) => {
        const st = shareTokenStatus(t)
        const perms = t.permissions?.full
          ? 'full'
          : Object.entries(t.permissions ?? {})
              .filter(([, v]) => v === true)
              .map(([k]) => k)
              .join(',') || 'none'
        return `${t.tokenPrefix}… · ${st} · ${t.scope} ${t.collection}/${t.key || '*'} · ${perms} · used ${t.useCount ?? 0}×`
      })
      void reply(`${tokens.length} token(s):\n${lines.join('\n')}\nRevoke from the dashboard or: /revoke <prefix>`)
      return new Response(null, { status: 200 })
    }

    if (cmd === '/revoke' || cmd === 'revoke') {
      const prefix = rest.split(/\s+/)[0]
      if (!prefix) {
        void reply('Usage: /revoke <token-prefix> (first chars of the token, see /tokens)')
        return new Response(null, { status: 200 })
      }
      const { listShareTokens, revokeShareToken } = await import('@/lib/data-store')
      const t = listShareTokens(user.dbUserId).find(
        (x) => x.tokenPrefix.startsWith(prefix) || prefix === 'all',
      )
      if (!t) {
        void reply('No token with that prefix.')
        return new Response(null, { status: 200 })
      }
      const revoked = revokeShareToken(user.dbUserId, t.id)
      void reply(revoked ? `Revoked ${t.tokenPrefix}… immediately.` : 'Revoke failed.')
      return new Response(null, { status: 200 })
    }

    // ── V8 Fusion: Recall knowledge commands ─────────────────────────────
    if (cmd === '/spaces' || cmd === 'spaces') {
      const recall = await import('@/lib/fusion/recall')
      const spaces = await recall.listSpaces(user)
      if (spaces.length === 0) {
        void reply('No knowledge spaces yet. Create one from the dashboard (Knowledge → Recall).')
        return new Response(null, { status: 200 })
      }
      void reply(
        `${spaces.length} space(s):\n` +
          spaces
            .slice(0, 15)
            .map((s) => `${s.name} · ${s.docCount} docs · ${s.chunkCount} chunks · ${s.searchMode}`)
            .join('\n'),
      )
      return new Response(null, { status: 200 })
    }

    if (cmd === '/knowledgeinfo' || cmd === 'knowledgeinfo') {
      const name = rest.split(/\s+/)[0]
      if (!name) {
        void reply('Usage: /knowledgeinfo <space-name>')
        return new Response(null, { status: 200 })
      }
      const recall = await import('@/lib/fusion/recall')
      const spaces = await recall.listSpaces(user)
      const space = spaces.find((x) => x.name.toLowerCase() === name.toLowerCase())
      if (!space) {
        void reply(`No space named "${name}". See /spaces.`)
        return new Response(null, { status: 200 })
      }
      const docs = await recall.listDocuments(user, space.id)
      const indexed = docs.filter((d) => d.status === 'indexed').length
      const failed = docs.filter((d) => d.status === 'failed' || d.status === 'unsupported').length
      void reply(
        `Space "${space.name}" (${space.id})\nDocuments: ${docs.length} (${indexed} indexed, ${failed} failed)\nChunks: ${space.chunkCount}\nSearch mode: ${space.searchMode}\nAdvanced config lives in the dashboard.`,
      )
      return new Response(null, { status: 200 })
    }

    if (cmd === '/addknowledge' || cmd === 'addknowledge') {
      const spaceIdx = rest.indexOf(' ')
      if (spaceIdx === -1) {
        void reply('Usage: /addknowledge <space-name> <text document…>')
        return new Response(null, { status: 200 })
      }
      const name = rest.slice(0, spaceIdx)
      const text = rest.slice(spaceIdx + 1).trim()
      if (!text) {
        void reply('Usage: /addknowledge <space-name> <text document…>')
        return new Response(null, { status: 200 })
      }
      const recall = await import('@/lib/fusion/recall')
      const spaces = await recall.listSpaces(user)
      const space = spaces.find((x) => x.name.toLowerCase() === name.toLowerCase())
      if (!space) {
        void reply(`No space named "${name}". Create it in the dashboard first (Knowledge → Recall), then /addknowledge here.`)
        return new Response(null, { status: 200 })
      }
      const doc = await recall.ingestDocument(user, space, {
        filename: `telegram-${Date.now().toString(36)}.txt`,
        text,
        source: 'telegram',
      })
      if ('error' in doc) {
        void reply(`Ingest failed: ${doc.error}`)
        return new Response(null, { status: 200 })
      }
      const saved = doc as import('@/lib/fusion/recall').KnowledgeDoc
      void reply(
        `Added to "${space.name}" — document ${saved.id}${saved.status === 'indexed' ? `, indexed into ${saved.chunkCount} chunk(s)` : `, status: ${saved.status}`}. Searchable immediately.`,
      )
      return new Response(null, { status: 200 })
    }

    if (cmd === '/searchknowledge' || cmd === 'searchknowledge') {
      const spaceIdx = rest.indexOf(' ')
      if (spaceIdx === -1) {
        void reply('Usage: /searchknowledge <space-name> <query…>')
        return new Response(null, { status: 200 })
      }
      const name = rest.slice(0, spaceIdx)
      const query = rest.slice(spaceIdx + 1).trim()
      const recall = await import('@/lib/fusion/recall')
      const spaces = await recall.listSpaces(user)
      const space = spaces.find((x) => x.name.toLowerCase() === name.toLowerCase())
      if (!space) {
        void reply(`No space named "${name}". See /spaces.`)
        return new Response(null, { status: 200 })
      }
      const r = await recall.searchKnowledge(user, space, { query, limit: 5 })
      if (r.results.length === 0) {
        void reply(`No matches in "${space.name}" for "${query}".`)
        return new Response(null, { status: 200 })
      }
      const lines = r.results.map(
        (hit) => `${hit.filename}${hit.page ? ` p.${hit.page}` : ''}${hit.heading ? ` § ${hit.heading}` : ''} · score ${hit.score}\n${hit.content.slice(0, 200)}…`,
      )
      void reply(`${r.results.length} result(s) from "${space.name}" (${r.mode} mode):\n\n${lines.join('\n\n')}`)
      return new Response(null, { status: 200 })
    }

    // ── V8 Fusion: Paste + Vault ──────────────────────────────────────────
    if (cmd === '/paste' || cmd === 'paste') {
      const sep = rest.indexOf('|')
      const title = sep === -1 ? `telegram-${Date.now().toString(36)}` : rest.slice(0, sep).trim()
      const content = sep === -1 ? rest : rest.slice(sep + 1).trim()
      if (!content.trim()) {
        void reply('Usage: /paste <title> | <content> (or just /paste <content>)')
        return new Response(null, { status: 200 })
      }
      const paste = await import('@/lib/fusion/paste')
      const r = await paste.createPaste(user, { title, content, isPublic: false })
      if (!r.ok) {
        void reply(`Paste failed: ${r.error}`)
        return new Response(null, { status: 200 })
      }
      void reply(`Snippet saved: ${r.paste.title} (${Buffer.byteLength(r.paste.content, 'utf-8')} bytes, private). Manage and share it from the dashboard (Tools → Paste).`)
      return new Response(null, { status: 200 })
    }

    if (cmd === '/vault' || cmd === 'vault') {
      const vault = await import('@/lib/fusion/vault')
      const secrets = await vault.listVault(user)
      if (secrets.length === 0) {
        void reply('Vault is empty. Seal secrets from the dashboard (Tools → Vault) — values are AES-GCM encrypted at rest.')
        return new Response(null, { status: 200 })
      }
      const lines = secrets.slice(0, 20).map((s) => `${s.name} · ${s.group} · ${s.masked} · updated ${s.updatedAt.slice(0, 10)}`)
      void reply(`${secrets.length} secret(s):\n${lines.join('\n')}\nValues never leave the server — reveal them only from the dashboard.`)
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
    commands: [
      '/start', '/help', '/auth', '/deauth',
      '/set', '/get', '/del', '/list', '/collections', '/stats', '/files',
      '/search', '/ttl', '/history', '/restore',
      '/backup', '/backups', '/restorebackup', '/sweep',
      '/tokens', '/revoke',
      '/spaces', '/knowledgeinfo', '/addknowledge', '/searchknowledge',
      '/paste', '/vault',
    ],
  })
}
