import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'

/**
 * Onyx Base — Telegram persistence layer.
 *
 * Every write (set / delete) is mirrored into a private Telegram chat as a
 * structured JSON message. This gives us a durable, human-readable backup that
 * survives full database resets. Message IDs are stored on the Record for
 * later editing / audit.
 *
 * Chat ID + Bot Token resolution: each user can set their OWN chat ID and
 * (optionally) their OWN bot token via the dashboard (stored in data-store).
 * When a user provides a custom bot token, their writes go to their own bot /
 * chat — fully self-hosted storage. When omitted, the server env defaults are
 * used. The bot token is NEVER exposed to the client after it is saved.
 *
 * Durability contract (v4 merge sync): /v1 mutations AWAIT the merged manifest
 * pin before responding (see kv.setKey/deleteKey + syncAccountManifestToTelegram),
 * so an `ok` response means the data survived the instance. Only the
 * human-speed dashboard paths still use debounced background sync.
 */

import { perfCount, perfLatency } from '@/lib/perf'

const ENV_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || ''
const ENV_CHAT_ID = process.env.TELEGRAM_CHAT_ID || ''

/** Operator-level custom local Bot API server URL (optional). */
const ENV_BOT_API_URL = process.env.TELEGRAM_BOT_API_URL || ''

/** The cloud Bot API base URL (the default when no local server is configured). */
const CLOUD_BOT_API_BASE = 'https://api.telegram.org'

/** Cloud Bot API upload limit — 50 MB per file. */
export const CLOUD_UPLOAD_LIMIT_BYTES = 50 * 1024 * 1024
/** Cloud Bot API download (getFile) limit — 20 MB per file. */
export const CLOUD_DOWNLOAD_LIMIT_BYTES = 20 * 1024 * 1024
/** Max file size with a local Bot API server — 2 GB. */
export const LOCAL_BOT_API_LIMIT_BYTES = 2 * 1024 * 1024 * 1024

/** Resolve the effective bot token: override → env default. */
function resolveBotToken(botTokenOverride?: string): string {
  const t = botTokenOverride?.trim()
  return t || ENV_BOT_TOKEN
}

/**
 * Resolve the effective Bot API base URL (WITHOUT the /bot<token> suffix).
 * Priority: per-call override → env TELEGRAM_BOT_API_URL → cloud default.
 * Returns the bare origin (e.g. `https://api.telegram.org` or `http://localhost:8081`)
 * with no trailing slash.
 */
function resolveBotApiOrigin(botApiBaseUrlOverride?: string): string {
  const url = (botApiBaseUrlOverride?.trim() || ENV_BOT_API_URL || CLOUD_BOT_API_BASE).replace(/\/+$/, '')
  return url
}

/** Compute the Telegram Bot API base URL for a given bot token (+ optional local server). */
function resolveApiBase(botTokenOverride?: string, botApiBaseUrlOverride?: string): string {
  return `${resolveBotApiOrigin(botApiBaseUrlOverride)}/bot${resolveBotToken(botTokenOverride)}`
}

/**
 * Returns the effective custom Bot API base URL (per-user override or env).
 * Empty string means "cloud default (api.telegram.org) is being used".
 */
export function resolveEffectiveBotApiUrl(botApiBaseUrlOverride?: string): string {
  return (botApiBaseUrlOverride?.trim() || ENV_BOT_API_URL || '').trim()
}

/** Whether a custom local Bot API server is in use (per-user override or env). */
export function isUsingLocalBotApi(botApiBaseUrlOverride?: string): boolean {
  return Boolean(resolveEffectiveBotApiUrl(botApiBaseUrlOverride))
}

/**
 * The effective max upload size, in bytes. 2 GB when a local Bot API server is
 * configured, 50 MB otherwise (the cloud Bot API hard limit).
 */
export function effectiveUploadLimitBytes(botApiBaseUrlOverride?: string): number {
  return isUsingLocalBotApi(botApiBaseUrlOverride)
    ? LOCAL_BOT_API_LIMIT_BYTES
    : CLOUD_UPLOAD_LIMIT_BYTES
}

export interface TelegramPayload {
  owner: string
  collection: string
  key: string
  value: unknown
  valueType: string
  updatedAt: number
  op: 'SET' | 'DELETE'
}

export interface EventPayload {
  owner: string
  event: string // signup | login | apikey.create | apikey.revoke | export | collection.create | collection.delete
  detail?: string
  source?: string
  ts: number
}

export function isTelegramConfigured(chatIdOverride?: string, botTokenOverride?: string) {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  return Boolean(resolveBotToken(botTokenOverride) && chatId)
}

/**
 * Human-readable label for the active Bot API backend — shown in the settings UI
 * so the user knows whether they're on the 50 MB cloud path or the 2 GB local path.
 */
export function getBotApiBackendLabel(botApiBaseUrlOverride?: string): string {
  return isUsingLocalBotApi(botApiBaseUrlOverride) ? 'Local Bot API server' : 'Cloud Bot API (api.telegram.org)'
}

/**
 * Fetch wrapper with a hard 5-second timeout. The Telegram API is normally
 * fast (<500ms). If the network is unreachable (e.g. sandbox blocking
 * api.telegram.org), we abort quickly so the request doesn't hang forever
 * and tie up server resources.
 */
/**
 * Flood circuit-breaker. Consecutive FLOOD-CLASS failures (HTTP 429s and
 * network-level errors) open the breaker; while open, ALL Bot API calls
 * short-circuit to a synthetic 429 WITHOUT touching the network, so the
 * flood can actually decay instead of being sustained by our own retries.
 * Any success closes it immediately. Per-instance (each instance quiets
 * itself after its own failures — aggregate load still collapses).
 *
 * ONLY 429s and network errors count. Benign 4xx responses (a deleteMessage
 * for an already-deleted doc, a "message is not modified" edit, bad request
 * shapes) are LOGIC outcomes, not flood signals — counting them tripped the
 * breaker on perfectly healthy traffic (production proof: the superseded-doc
 * cleanup fires one deleteMessage per sync; five of those 400s in a row put
 * the whole instance into a 120s outage where every write returned
 * durable:false instantly — the "creation broken" symptom).
 *
 * Without this, a sick bot + retried syncs/repairs/rehydrates form a
 * self-sustaining flood: every call 429s, every 429 schedules another call,
 * and nothing ever succeeds. With this, the system goes quiet-and-honest
 * (fast durable:false) for a SHORT window until Telegram recovers.
 */
let floodFailures = 0
let breakerOpenUntil = 0
const BREAKER_THRESHOLD = 8
const BREAKER_COOLDOWN_MS = 30_000

let lastBreakerError: string | null = null

/** Depth counter for best-effort (cleanup-class) calls that must NOT arm the
 * shared throttle window or count toward the breaker. Rationale (the
 * cleanup-poison cascade): every V7 write supersedes one sync doc and fires a
 * fire-and-forget delete right after the pin. During a throttle storm that
 * best-effort delete hits a 429 itself — and its recordThrottle ARMED the
 * shared per-instance window, so the NEXT REAL write waited out (or failed
 * inside) a window opened by garbage collection. The storm then fed itself:
 * write → 429 → cleanup delete → 429 → window extended → next write 429 → …
 * Cleanup-class calls now (a) never arm the window, (b) never count toward
 * the breaker, and (c) are skipped outright while a window is live (calling
 * into a live window re-violates and EXTENDS it). A skipped cleanup is
 * harmless: the superseded doc is already unreferenced garbage in chat
 * history — compaction sweeps it later, nothing ever reads it again. */
let suppressThrottleArm = 0

export function telegramBreakerStatus(): {
  open: boolean
  failures: number
  coolsDownInMs: number
  lastError: string | null
} {
  const open = Date.now() < breakerOpenUntil
  return {
    open,
    failures: floodFailures,
    coolsDownInMs: open ? breakerOpenUntil - Date.now() : 0,
    lastError: lastBreakerError,
  }
}

function fakeFloodResponse(): Response {
  const retryAfterSecs = Math.max(1, Math.ceil((breakerOpenUntil - Date.now()) / 1000))
  return new Response(
    JSON.stringify({
      ok: false,
      description: `Too Many Requests: retry after ${retryAfterSecs} (local flood breaker open)`,
      parameters: { retry_after: retryAfterSecs },
    }),
    { status: 429, headers: { 'Content-Type': 'application/json' } },
  )
}

/**
 * Most recent HTTP 429 from Telegram observed on THIS instance (with
 * Telegram's own retry_after). Exposed to API responses so programmatic
 * clients (rge-hub) can back off precisely instead of hammering through a
 * throttle and escalating it into a ban. Stale after 10 minutes.
 */
let lastThrottle: { retryAfterSecs: number; observedAt: number; path: string } | null = null

async function recordThrottle(url: string, res: Response): Promise<void> {
  try {
    const data = (await res.json()) as { parameters?: { retry_after?: number } }
    const secs = Number(data?.parameters?.retry_after)
    lastThrottle = {
      retryAfterSecs: Number.isFinite(secs) && secs > 0 ? Math.min(secs, 120) : 60,
      observedAt: Date.now(),
      path: new URL(url).pathname,
    }
  } catch {
    try {
      lastThrottle = { retryAfterSecs: 60, observedAt: Date.now(), path: new URL(url).pathname }
    } catch {
      /* ignore */
    }
  }
}

export function lastThrottleInfo(): { retryAfterSecs: number; observedAt: number; path: string } | null {
  if (!lastThrottle) return null
  if (Date.now() - lastThrottle.observedAt > 10 * 60_000) return null
  return lastThrottle
}

/**
 * Milliseconds remaining in Telegram's current throttle window on THIS
 * instance (retry_after + 2s margin), or 0 when there is no live throttle.
 * Sync funnels check this FIRST and yield (no calls at all) while it is
 * positive: calling into a live throttle re-violates and EXTENDS it, which
 * is how one failed op used to spawn minutes of self-sustaining swarm.
 */
export function throttleYieldMs(): number {
  if (!lastThrottle) return 0
  const endsAt = lastThrottle.observedAt + (lastThrottle.retryAfterSecs + 2) * 1000
  const remaining = endsAt - Date.now()
  return remaining > 0 ? remaining : 0
}

/**
 * Record a SELF-IMPOSED pacing throttle (cooperative index pacing yielded
 * because the tip is younger than the global write interval). Same shape
 * as a Telegram throttle so clients back off uniformly — it IS a throttle,
 * just one we chose instead of one Telegram forced on us.
 */
export function notePacingThrottle(retryAfterSecs: number): void {
  lastThrottle = {
    retryAfterSecs: Math.max(1, Math.min(retryAfterSecs, 120)),
    observedAt: Date.now(),
    path: '(cooperative pacing)',
  }
}

function botMethodName(url: string): string {
  try {
    return new URL(url).pathname.split('/').pop() || 'unknown'
  } catch {
    return 'unknown'
  }
}

async function breakerFetch(url: string, init?: RequestInit): Promise<Response> {
  if (Date.now() < breakerOpenUntil) return fakeFloodResponse()
  try {
    const res = await fetch(url, init)
    if (res.ok) {
      floodFailures = 0
      breakerOpenUntil = 0
      lastBreakerError = null
    } else if (res.status === 429) {
      if (suppressThrottleArm > 0) {
        // Cleanup-class 429: honest log + counter, but never arm the shared
        // window and never count toward the breaker (see the comment block on
        // suppressThrottleArm — the cleanup-poison cascade).
        perfCount('tg:quietThrottleSkip')
        console.warn(
          `[telegram] best-effort call throttled (quiet — window NOT armed): ${new URL(url).pathname}`,
        )
        return res
      }
      // FLOOD-CLASS: a real Telegram throttle. Counts toward the breaker
      // and arms the throttle window.
      floodFailures += 1
      lastBreakerError = `HTTP 429 on ${new URL(url).pathname}`
      void recordThrottle(url, res.clone())
      if (floodFailures >= BREAKER_THRESHOLD) {
        breakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS
        console.error(
          `[telegram] flood breaker OPEN (${floodFailures} consecutive 429s, last: ${lastBreakerError}) — quiet for ${BREAKER_COOLDOWN_MS / 1000}s`,
        )
      }
    } else {
      // Benign logic outcome (400/404/409 … e.g. "message to delete not
      // found"). Does NOT count toward the breaker — see the breaker comment
      // block above for the production incident counting these caused.
      lastBreakerError = `HTTP ${res.status} on ${new URL(url).pathname} (benign, not counted)`
    }
    return res
  } catch (err) {
    floodFailures += 1
    lastBreakerError = `network: ${err instanceof Error ? err.message : String(err)}`.slice(0, 120)
    if (floodFailures >= BREAKER_THRESHOLD) {
      breakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS
      console.error(
        `[telegram] flood breaker OPEN (${floodFailures} consecutive failures, last: ${lastBreakerError}) — quiet for ${BREAKER_COOLDOWN_MS / 1000}s`,
      )
    }
    throw err
  }
}

function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 5000): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  return breakerFetch(url, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer))
}

interface BotJsonResponse {
  ok: boolean
  description?: string
  result?: any
}

/**
 * GET JSON from the Bot API. SINGLE attempt on 429s — fail fast (the
 * 429 sleep used to live here and layered into minutes-long pileups).
 * Returns the parsed body, or null on transport failure. Transport blips
 * still get one immediate retry via the catch below.
 */
async function getBotJson(url: string): Promise<BotJsonResponse | null> {
  perfCount(`tg:${botMethodName(url)}`)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const t0 = Date.now()
      const res = await fetchWithTimeout(url)
      perfLatency(`tg-rtt:${botMethodName(url)}`, Date.now() - t0)
      const data = (await res.json().catch(() => null)) as BotJsonResponse | null
      if (!data) return null
      if (data.ok) return data
      // FLOOD-SAFE: never sleep out a 429 inside the request. Layered
      // 429-sleeps (here x sync attempts x verify rounds x repairs) stacked
      // past two minutes per write — the engine of the death spiral.
      // breakerFetch->recordThrottle already armed throttleYieldMs, so sync
      // funnels yield at zero cost; the sync/backstop/client retry owns the
      // wait. Transport blips still get attempt 2 via the catch below.
      return data
    } catch {
      if (attempt === 0) continue
      return null
    }
  }
  return null
}

/**
 * POST JSON to the Bot API (same fail-fast contract as getBotJson).
 * Used by pin/edit flows.
 */
async function postBotJson(url: string, body: unknown): Promise<BotJsonResponse | null> {
  perfCount(`tg:${botMethodName(url)}`)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const t0 = Date.now()
      const res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      perfLatency(`tg-rtt:${botMethodName(url)}`, Date.now() - t0)
      const data = (await res.json().catch(() => null)) as BotJsonResponse | null
      if (!data) return null
      if (data.ok) return data
      // FLOOD-SAFE: never sleep out a 429 inside the request. Layered
      // 429-sleeps (here x sync attempts x verify rounds x repairs) stacked
      // past two minutes per write — the engine of the death spiral.
      // breakerFetch->recordThrottle already armed throttleYieldMs, so sync
      // funnels yield at zero cost; the sync/backstop/client retry owns the
      // wait. Transport blips still get attempt 2 via the catch below.
      return data
    } catch {
      if (attempt === 0) continue
      return null
    }
  }
  return null
}

/**
 * Fire-and-forget wrapper: runs an async function on the next tick without
 * any chance of an unhandled rejection crashing the process. All Telegram
 * sends go through this so a network failure can NEVER take down the server.
 */
function fireAndForget(fn: () => Promise<unknown>): void {
  setImmediate(() => {
    try {
      const p = fn()
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          /* swallow — Telegram is best-effort */
        })
      }
    } catch {
      /* swallow */
    }
  })
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function formatPayload(payload: TelegramPayload): string {
  const header =
    `🗂 <b>Onyx Base · ${payload.op}</b>\n` +
    `<b>owner:</b> <code>${escapeHtml(payload.owner)}</code>\n` +
    `<b>collection:</b> <code>${escapeHtml(payload.collection)}</code>\n` +
    `<b>key:</b> <code>${escapeHtml(payload.key)}</code>\n` +
    `<b>type:</b> ${escapeHtml(payload.valueType)}\n` +
    `<b>updatedAt:</b> ${payload.updatedAt}\n` +
    `─────────────────`
  const body = escapeHtml(JSON.stringify(payload.value, null, 2))
  return `${header}\n<pre><code class="language-json">${body}</code></pre>`
}

const EVENT_EMOJI: Record<string, string> = {
  signup: '🎉',
  login: '🔐',
  'apikey.create': '🗝️',
  'apikey.revoke': '🚫',
  export: '📤',
  'collection.create': '📁',
  'collection.delete': '🗑️',
}

function formatEvent(payload: EventPayload): string {
  const emoji = EVENT_EMOJI[payload.event] || '📌'
  const lines = [
    `${emoji} <b>Onyx Base · ${escapeHtml(payload.event)}</b>`,
    `<b>owner:</b> <code>${escapeHtml(payload.owner)}</code>`,
  ]
  if (payload.source) lines.push(`<b>source:</b> ${escapeHtml(payload.source)}`)
  if (payload.detail) lines.push(`<b>detail:</b> ${escapeHtml(payload.detail)}`)
  lines.push(`<b>at:</b> ${new Date(payload.ts * 1000).toISOString()}`)
  return lines.join('\n')
}

/** Send a KV operation to the Telegram backup channel. Returns the message id (or null). */
export async function sendKvMessage(
  payload: TelegramPayload,
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<number | null> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) return null

  try {
    const text = formatPayload(payload)
    const res = await fetchWithTimeout(`${resolveApiBase(botTokenOverride, botApiBaseUrlOverride)}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    })
    const data = (await res.json()) as { ok: boolean; result?: { message_id: number }; description?: string }
    if (!data.ok) {
      console.error('[telegram] sendMessage failed:', data.description)
      return null
    }
    return data.result?.message_id ?? null
  } catch (err) {
    console.error('[telegram] sendMessage error:', err)
    return null
  }
}

/**
 * Send an account/event notification (signup, login, apikey.create, etc.) to
 * the Telegram channel. Fire-and-forget — never blocks the caller.
 */
export async function sendEventMessage(payload: EventPayload, chatIdOverride?: string, botTokenOverride?: string, botApiBaseUrlOverride?: string): Promise<boolean> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) return false
  try {
    const text = formatEvent(payload)
    const res = await fetchWithTimeout(`${resolveApiBase(botTokenOverride, botApiBaseUrlOverride)}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    })
    const data = (await res.json()) as { ok: boolean; description?: string }
    if (!data.ok) {
      console.error('[telegram] sendEventMessage failed:', data.description)
      return false
    }
    return true
  } catch (err) {
    console.error('[telegram] sendEventMessage error:', err)
    return false
  }
}

/** Edit an existing backup message (used when a key is updated). */
export async function editKvMessage(
  messageId: number,
  payload: TelegramPayload,
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<boolean> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) return false
  try {
    const text = formatPayload(payload)
    const res = await fetchWithTimeout(`${resolveApiBase(botTokenOverride, botApiBaseUrlOverride)}/editMessageText`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    })
    const data = (await res.json()) as { ok: boolean; description?: string }
    return data.ok
  } catch (err) {
    console.error('[telegram] editMessageText error:', err)
    return false
  }
}

// ─── V8 Telegram bot (webhook command replies) ───────────────────────────────

/**
 * Send a plain-text bot reply (the V8 webhook command interface — /api/v8/telegram).
 * Marks messages as replies to the triggering command when possible.
 */
export async function sendBotText(
  chatId: string,
  text: string,
  replyToMessageId?: number,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<boolean> {
  if (!isTelegramConfigured(chatId, botTokenOverride)) return false
  try {
    const body: Record<string, unknown> = {
      chat_id: chatId,
      text: text.slice(0, 4000),
      disable_web_page_preview: true,
    }
    if (replyToMessageId) body.reply_parameters = { message_id: replyToMessageId, allow_sending_without_reply: true }
    const res = await fetchWithTimeout(`${resolveApiBase(botTokenOverride, botApiBaseUrlOverride)}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = (await res.json()) as { ok: boolean; description?: string }
    if (!data.ok) {
      console.error('[telegram] sendBotText failed:', data.description)
      return false
    }
    return true
  } catch (err) {
    console.error('[telegram] sendBotText error:', err)
    return false
  }
}

/** Delete a backup message (used when a key is deleted). */
export async function deleteKvMessage(messageId: number, chatIdOverride?: string, botTokenOverride?: string, botApiBaseUrlOverride?: string): Promise<boolean> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) return false
  try {
    const res = await fetchWithTimeout(`${resolveApiBase(botTokenOverride, botApiBaseUrlOverride)}/deleteMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
    })
    const data = (await res.json()) as { ok: boolean; description?: string }
    return data.ok
  } catch (err) {
    console.error('[telegram] deleteMessage error:', err)
    return false
  }
}

// ─── Identity manifest (pinned-message recovery) ─────────────────────────────
//
// Telegram Bot API normally cannot read back messages a bot has sent. The ONE
// exception is the chat's *pinned* message: `getChat` returns it as a full
// Message object (including text). We exploit this to build a durable,
// auto-recoverable identity vault:
//
//   1. On every identity event (user create / apikey create / apikey revoke)
//      we build a JSON manifest of ALL users + apikeys and write it to the
//      chat's pinned message (edit-in-place if our manifest is already pinned,
//      otherwise send + pin a new one).
//   2. On cold boot or on an auth miss, we call `getChat`, read the pinned
//      message text, parse the manifest, and rehydrate the local store.
//
// This makes API keys survive full sandbox resets — the manifest lives in the
// user's Telegram chat and is fetched + matched whenever a key is needed.

/** Marker prefix so we can recognise our own pinned manifest among other pins. */
const MANIFEST_MARKER = 'CLOUDKV_IDENTITY_MANIFEST_V1'

interface PinnedMessage {
  message_id: number
  text: string | null
  caption: string | null
  /** Present when the pinned message is a document (full-state manifest). */
  document?: {
    file_id: string
    file_unique_id: string
    file_name?: string
    mime_type?: string
    file_size?: number
  }
}

interface GetChatResult {
  ok: boolean
  description?: string
  result?: {
    type: string
    title?: string
    username?: string
    pinned_message?: PinnedMessage
  }
}

/**
 * Send (or update) the identity manifest as the chat's pinned message.
 * - If the current pinned message is already our manifest, edit it in place.
 * - Otherwise, send a new message and pin it (unpins the previous pin).
 *
 * Returns the message_id of the pinned manifest, or null on failure.
 */
export async function sendAndPinManifest(
  manifestJson: string,
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<number | null> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) return null

  const apiBase = resolveApiBase(botTokenOverride, botApiBaseUrlOverride)
  const text = `${MANIFEST_MARKER}\n${manifestJson}`

  try {
    // 1. Check for an existing pinned manifest we can edit in place.
    const chatRes = await fetchWithTimeout(`${apiBase}/getChat?chat_id=${encodeURIComponent(chatId)}`)
    const chat = (await chatRes.json()) as GetChatResult
    const pinned = chat.result?.pinned_message
    const pinnedText = pinned?.text ?? pinned?.caption ?? null
    const pinnedIsOurs = !!pinned && !!pinnedText && pinnedText.startsWith(MANIFEST_MARKER)

    if (pinnedIsOurs && pinned) {
      // Edit the existing pinned manifest in place.
      const editRes = await fetchWithTimeout(`${apiBase}/editMessageText`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: pinned.message_id,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
      })
      const editData = (await editRes.json()) as { ok: boolean }
      if (editData.ok) return pinned.message_id
      // fall through to send+pin if edit failed (e.g. content identical)
    }

    // 2. Send a new manifest message and pin it.
    const sendRes = await fetchWithTimeout(`${apiBase}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    })
    const sendData = (await sendRes.json()) as {
      ok: boolean
      description?: string
      result?: { message_id: number }
    }
    if (!sendData.ok || !sendData.result) {
      console.error('[telegram] manifest sendMessage failed:', sendData.description)
      return null
    }
    const newMessageId = sendData.result.message_id

    // Pin it. disable_notification = true so it doesn't notify the whole chat.
    const pinRes = await fetchWithTimeout(`${apiBase}/pinChatMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: newMessageId,
        disable_notification: true,
      }),
    })
    const pinData = (await pinRes.json()) as { ok: boolean; description?: string }
    if (!pinData.ok) {
      // Message was sent but couldn't be pinned (bot may not be admin). The
      // manifest still exists in the chat history, just not pinned — we keep
      // the message_id so at least the most recent send is discoverable.
      console.warn('[telegram] pinChatMessage failed (bot may need admin rights):', pinData.description)
    }
    return newMessageId
  } catch (err) {
    console.error('[telegram] sendAndPinManifest error:', err)
    return null
  }
}

/**
 * Fetch the pinned identity manifest from the chat. Returns the raw manifest
 * JSON string (without the marker prefix), or null if the chat has no pinned
 * message, the pin isn't ours, or Telegram is unreachable.
 *
 * Handles BOTH formats:
 *   - Text message (legacy / small manifests): the JSON is inline in the text.
 *   - Document (full-state manifest, ≥ ~3 KB): the pinned message is a
 *     `.json` document whose caption starts with the marker. We fetch the
 *     file_id, download it, and return its contents.
 */
export async function fetchPinnedManifest(
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<string | null> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) return null
  const apiBase = resolveApiBase(botTokenOverride, botApiBaseUrlOverride)
  const botToken = resolveBotToken(botTokenOverride)

  try {
    const chatRes = await fetchWithTimeout(`${apiBase}/getChat?chat_id=${encodeURIComponent(chatId)}`)
    const chat = (await chatRes.json()) as GetChatResult
    if (!chat.ok || !chat.result) {
      console.error('[telegram] getChat failed for manifest fetch:', chat.description)
      return null
    }
    const pinned = chat.result.pinned_message
    if (!pinned) return null

    // Case 1: text manifest (small / legacy).
    const pinnedText = pinned.text ?? null
    if (pinnedText && pinnedText.startsWith(MANIFEST_MARKER)) {
      return pinnedText.slice(MANIFEST_MARKER.length).trim()
    }

    // Case 2: document manifest (full state). The JSON is in the document,
    // the marker is in the caption.
    const pinnedCaption = pinned.caption ?? null
    const doc = pinned.document
    if (doc && pinnedCaption && pinnedCaption.startsWith(MANIFEST_MARKER) && doc.file_id) {
      // Resolve a fresh download URL for the document's file_id.
      const dl = await getFileDownloadUrl(doc.file_id, botTokenOverride, botApiBaseUrlOverride)
      if (!dl) {
        console.error('[telegram] full-state manifest: getFile failed for file_id', doc.file_id)
        return null
      }
      const fileRes = await fetchWithTimeout(dl.url)
      if (!fileRes.ok) {
        console.error('[telegram] full-state manifest: download failed', fileRes.status)
        return null
      }
      return await fileRes.text()
    }

    return null
  } catch (err) {
    console.error('[telegram] fetchPinnedManifest error:', err)
    return null
  }
}

/**
 * Send (or edit) the full-state manifest as a pinned Telegram **document**.
 *
 * Why a document, not a text message? Telegram caps text messages at 4096
 * chars — far too small for a manifest containing records, logs, files, etc.
 * Documents support up to 50 MB (cloud Bot API) or 2 GB (local Bot API), so
 * the entire app state fits with room to spare. This is the durability layer
 * that makes Onyx Base work on serverless (Vercel) — every write updates this
 * pinned document, and every cold boot reads it back. Free + unlimited.
 *
 * The caption carries the marker so `fetchPinnedManifest` recognises it.
 */
export async function sendAndPinFullState(
  stateJson: string,
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<number | null> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) return null
  const apiBase = resolveApiBase(botTokenOverride, botApiBaseUrlOverride)
  const caption = `${MANIFEST_MARKER}\nfull-state`

  try {
    // 1. Check for an existing pinned full-state document we can replace.
    const chatRes = await fetchWithTimeout(`${apiBase}/getChat?chat_id=${encodeURIComponent(chatId)}`)
    const chat = (await chatRes.json()) as GetChatResult
    const pinned = chat.result?.pinned_message
    const pinnedCaption = pinned?.caption ?? null
    const pinnedIsOurs = !!pinned && !!pinnedCaption && pinnedCaption.startsWith(MANIFEST_MARKER)

    // Build the document payload once.
    const bytes = Buffer.from(stateJson, 'utf-8')
    const blob = new Blob([bytes], { type: 'application/json' })
    const fileName = `onyxbase-state.json`

    if (pinnedIsOurs && pinned?.message_id) {
      // Delete the old pinned document, then send a fresh one.
      // (Telegram has no editMessageDocument for arbitrary files — we must
      // delete + resend. The new message gets re-pinned below.)
      try {
        await fetchWithTimeout(`${apiBase}/deleteMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, message_id: pinned.message_id }),
        })
      } catch {
        // swallow — stale pin will be replaced
      }
    }

    // 2. Send the new full-state document.
    const form = new FormData()
    form.append('chat_id', chatId)
    form.append('document', blob, fileName)
    form.append('caption', caption.slice(0, 1024))
    form.append('disable_notification', 'true')

    const sendRes = await breakerFetch(`${apiBase}/sendDocument`, { method: 'POST', body: form })
    const sendData = (await sendRes.json()) as {
      ok: boolean
      description?: string
      result?: { message_id: number }
    }
    if (!sendData.ok || !sendData.result) {
      console.error('[telegram] full-state sendDocument failed:', sendData.description)
      return null
    }
    const newMessageId = sendData.result.message_id

    // 3. Pin it.
    const pinRes = await fetchWithTimeout(`${apiBase}/pinChatMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: newMessageId, disable_notification: true }),
    })
    const pinData = (await pinRes.json()) as { ok: boolean; description?: string }
    if (!pinData.ok) {
      console.warn('[telegram] full-state pinChatMessage failed:', pinData.description)
    }
    return newMessageId
  } catch (err) {
    console.error('[telegram] sendAndPinFullState error:', err)
    return null
  }
}

// ─── V4: Per-account manifests ───────────────────────────────────────────────
//
// Problem with V3 (sendAndPinFullState): ONE pinned document holds ALL users'
// data. As any single user grows, the whole blob grows, and every write
// re-uploads the entire world's data. A single power user could push the file
// toward the 50 MB cloud limit and break the platform for everyone.
//
// V4 splits storage by account:
//
//   1. A tiny PINNED INDEX message (text, <4 KB, always fits) carries a
//      `userId → { messageId, fileId, recordCount, bytes, updatedAt }` map.
//      This is the only pinned message — cheap to fetch + re-pin.
//
//   2. One NON-PINNED document message per account, captioned
//      `CLOUDKV_ACCOUNT_MANIFEST_V4\nuserId=usr_xxx`. Each carries ONLY that
//      user's records / logs / files / shareTokens / collectionNames /
//      telegramConfigs. Each grows independently — one user hitting 40 MB
//      doesn't affect anyone else.
//
//   3. System data (adminKeys, the admin user itself) lives in a special
//      account manifest with userId='__system__'.
//
// Telegram only allows ONE pinned message per chat, so per-account manifests
// are regular messages whose message_ids are tracked by the pinned index.
//
// Backward compatibility: the old V3 full-state pin is left IN PLACE during
// migration (never deleted) — it serves as a fallback + backup. The V4 index
// is pinned on top of it (Telegram auto-unpins the old one), but the old
// message stays in the chat history and `fetchPinnedManifest` (V3 path) is
// kept working as a fallback if the V4 index is ever lost.

/** Marker for the V4 pinned account index (legacy read-only). */
const ACCOUNT_INDEX_MARKER = 'CLOUDKV_ACCOUNT_INDEX_V4'

/** Accept every account-index wire version (V4 legacy, legacy V6, V7 Ignis, V8 Fusion). */
function isIndexVersion(v: unknown): boolean {
  return v === 4 || v === 6 || v === 7 || v === 8
}

/** Marker for the legacy V6 pinned account index (legacy read-only). */
const ACCOUNT_INDEX_MARKER_V6 = 'CLOUDKV_ACCOUNT_INDEX_V6'

/** Caption marker for the legacy V6 full index DOCUMENT in ref mode (legacy read-only). */
const ACCOUNT_INDEX_DOC_MARKER_V6 = 'CLOUDKV_ACCOUNT_INDEX_DOC_V6'

// ─── V8 marker generation (CURRENT writer) ─────────────────────────────────
// Wire-marker generations, in order:
//   CLOUDKV_ACCOUNT_INDEX_V4        — V4 era (legacy pin, read-only)
//   CLOUDKV_ACCOUNT_INDEX_V6 / _DOC_V6 + onyxbase-v6-index.json.gz — V6 era
//   ONYXBASE_ACCOUNT_INDEX_V8 / _DOC_V8 + onyxbase-v8-index.json.gz — CURRENT
// Old markers remain READABLE forever (pins written by older deployments must
// keep parsing — dual-marker read compat, zero migration); only WRITES move to
// the V8 names so the chat no longer shows "v6 architecture" files on every
// index pin. The payload under every marker is the same AccountIndex JSON
// (version 8 entries, format 8 accounts for V8 Fusion).

/** Marker for the V8 pinned account index (inline mode) — current writer. */
const ACCOUNT_INDEX_MARKER_V8 = 'ONYXBASE_ACCOUNT_INDEX_V8'

/** Caption marker for the full index DOCUMENT in ref mode — current writer. */
const ACCOUNT_INDEX_DOC_MARKER_V8 = 'ONYXBASE_ACCOUNT_INDEX_DOC_V8'

/** Caption marker for V7 'Ignis' LSM segment documents (binary SSTables). */
export const V7_SEGMENT_MARKER = 'CLOUDKV_V7_IGNIS_SEGMENT'
/** Caption marker for the V7 'Ignis' sync document (core + ops + segment refs). */
export const V7_SYNC_DOC_MARKER = 'CLOUDKV_V7_IGNIS_SYNCDOC'

// ─── V8 'Fusion': collection text files + index pin ────────────────────────
/** Caption marker for a V8 Fusion collection file (gzipped JSON text shard). */
export const V8_COLLECTION_MARKER = 'CLOUDKV_V8_FUSION_COLLECTION'
/** Caption marker for a V8 Fusion core document (identity manifest). */
export const V8_CORE_MARKER = 'CLOUDKV_V8_FUSION_CORE'

/**
 * Inline budget for the pinned index text. Telegram text messages cap hard
 * at 4096 chars; the production index was already at 3977/4096 with plain
 * V4 entries, so V6 switches to ref mode (a constant-size pointer pin to a
 * gzipped index document) before hitting the wall. Readers handle both.
 * (Env-tunable so test rigs can force ref mode with a single account.)
 */
const INDEX_INLINE_CHAR_BUDGET = Number(process.env.TELEGRAM_INDEX_INLINE_BUDGET ?? 3500)

/** Marker prefix for per-account manifest documents (caption). */
const ACCOUNT_MANIFEST_MARKER = 'CLOUDKV_ACCOUNT_MANIFEST_V4'

/** Special userId for system-wide data (adminKeys, admin user). */
export const SYSTEM_ACCOUNT_ID = '__system__'

/** One entry in the pinned V4 account index. */
export interface AccountIndexEntry {
  /** Public userId (e.g. `usr_abc123`) or `__system__`. */
  userId: string
  /** Telegram message_id of the account's manifest document. */
  messageId: number
  /** Telegram file_id of the manifest document (for re-download). */
  fileId: string
  /** Approximate byte size of the manifest document. */
  bytes: number
  /** Number of records in this account's manifest (for admin display). */
  recordCount: number
  /** ISO timestamp of the last sync. */
  updatedAt: string
}

// ─── legacy V6: chunked immutable base + tiny per-write delta ────────────────
//
// V4's per-account manifest re-uploaded the ENTIRE account on every durable
// write and hard-capped at one document (cloud Bot API: 50 MB up / 20 MB
// down), so a 100k-key collection made every SET a multi-MB, multi-second
// upload and any bigger account impossible. legacy V6 restructures the chat:
//
//   base  — the account's records sharded across IMMUTABLE gzipped chunk
//           documents (rewritten only by background compaction),
//   delta — ONE small document per account carrying the small "core" (user,
//           apiKeys, logs, files metadata, tombstones…) plus the record ops
//           since the last compaction. A durable write uploads ONLY this:
//           ~4 small Bot API calls, sub-second even on 100k-key accounts.
//
// Restores download every chunk + the delta in PARALLEL, so a 100k-key cold
// rehydrate is a bounded-width parallel fetch instead of one giant document.

/** Reference to one immutable base chunk document. */
export interface V6ChunkRef {
  fileId: string
  messageId: number
  /** Shard ordinal (0..n-1) — chunk order for assembly. */
  shard: number
  /** Records carried by this chunk. */
  count: number
  /** Gzipped byte size. */
  bytes: number
}

/** Reference to the account's current (mutable-by-replacement) delta doc. */
export interface V6DeltaRef {
  messageId: number
  fileId: string
  /** Op count in the delta (admin display + compaction trigger). */
  ops: number
  /** Gzipped byte size. */
  bytes: number
}

/** legacy V6 index entry for one account. */
export interface AccountEntryV6 {
  userId: string
  format: 6
  /**
   * Monotonic rev: the highest Telegram message_id among this account's
   * documents (delta or chunks). Any later durable state has a higher id,
   * so `tip.messageId >= mine` proves this instance's write is subsumed.
   */
  messageId: number
  /** Legacy-compatible pointer fields (delta doc when present, else last chunk). */
  fileId: string
  bytes: number
  recordCount: number
  updatedAt: string
  /** The immutable sharded record base. */
  base: {
    rev: number
    /** ISO time of the compaction that produced this base. */
    compactedAt: string
    chunks: V6ChunkRef[]
  }
  /** Current delta on top of base; null right after a compaction. */
  delta: V6DeltaRef | null
}



/** Runtime guard for the V6 entry shape. */
export function isV6Entry(e: unknown): e is AccountEntryV6 {
  return (
    typeof e === 'object' &&
    e !== null &&
    (e as { format?: unknown }).format === 6 &&
    typeof (e as { messageId?: unknown }).messageId === 'number' &&
    Array.isArray((e as { base?: { chunks?: unknown } }).base?.chunks)
  )
}

// ─── V7 'Ignis': LSM-Tree (IgnisDB architecture) over Telegram segments ─────
//
// legacy V6 kept every record in the instance's RAM (an in-memory store
// hydrated from the chunked base + delta). V7 'Ignis' ports the IgnisDB
// LSM-Tree (github.com/buraksocial/IgnisDB): the account's records live in
// immutable sorted SSTable segment documents; a small per-write sync doc
// carries the core + the unsealed ops (the Telegram WAL) + the segment refs;
// every RAM tier (hot LRU cache, parsed-segment cache, MemTable) is
// byte-budgeted — memory stays fixed at 64–128MB regardless of dataset size
// while Telegram provides the unlimited "disk".

/** V7 'Ignis' index entry for one account. */
export interface AccountEntryV7 {
  userId: string
  format: 7
  /** Highest Telegram message_id among this account's docs (sync doc or segments). */
  messageId: number
  /**
   * CHAIN VALIDATION (write-clobber fix): the exact message_id of THIS
   * entry's sync doc. A rival that pinned without consuming our doc can be
   * detected: the tip's `base` would point BELOW our `docId`.
   */
  docId?: number
  /**
   * The message_id of the PARENT sync doc this entry was built on (0 for a
   * migration base). Enables "the tip was built on my doc" checks without
   * downloading the tip doc.
   */
  base?: number
  /** The sync doc's file_id (legacy-compatible pointer field). */
  fileId: string
  /** Total account bytes (segments + sync doc). */
  bytes: number
  recordCount: number
  updatedAt: string
  /** LSM shape (compact — full segment refs live in the sync doc). */
  lsm: {
    /** Segment count (admin display + compaction trigger). */
    segments: number
    /** Unsealed ops in the sync doc. */
    walOps: number
  }
}

/** Any index entry shape (V4 legacy, legacy V6, V7 Ignis, V8 Fusion). */
export type AccountEntry = AccountIndexEntry | AccountEntryV6 | AccountEntryV7 | AccountEntryV8

/** Runtime guard for the V7 entry shape. */
export function isV7Entry(e: unknown): e is AccountEntryV7 {
  return (
    typeof e === 'object' &&
    e !== null &&
    (e as { format?: unknown }).format === 7 &&
    typeof (e as { messageId?: unknown }).messageId === 'number' &&
    typeof (e as { fileId?: unknown }).fileId === 'string'
  )
}

// ─── V8 'Fusion': collections as small text files + per-collection revs ────
//
// V7 'Ignis' was an LSM-Tree over immutable binary segments with a sync-doc
// WAL. V8 'Fusion' is deliberately simpler and faster for real traffic:
// EVERY collection is a small, plain TEXT file (gzipped JSON) that is
// rewritten write-and-replace; the pinned index carries a per-collection rev
// (highest Telegram message_id of that collection's files) so instances
// reconcile by rev, and collections larger than the shard target are split
// into deterministic key-hash shards so a single-key change rewrites only
// its shard. Telegram never edits a document, so "replace" = upload the new
// version (nearly instant for 100-300KB files), then repoint the index —
// atomic, no torn writes, no compaction, no chain-walking.

/** One durable collection shard file (a gzipped JSON text document). */
export interface V8ShardRef {
  /** Shard index within the collection's current shard split. */
  i: number
  fileId: string
  messageId: number
  bytes: number
  /** Live record count in this shard. */
  count: number
}

/** The index pin's durable pointer for one collection. */
export interface V8CollectionRef {
  /** Highest Telegram message_id among this collection's shard files — the
   * rev that other instances compare against (write-and-replace ordering). */
  rev: number
  /** Total live keys in the collection. */
  count: number
  /** Serialized raw (uncompressed) bytes of the collection. */
  bytes: number
  /** Current shard split (≥ 1). */
  shards: V8ShardRef[]
  /** Earliest record createdAt (UI display). */
  created?: string
  updatedAt: string
}

/** V8 'Fusion' index entry for one account. */
export interface AccountEntryV8 {
  userId: string
  format: 8
  /** Highest Telegram message_id among this account's docs (core + shards). */
  messageId: number
  /** The account's core (identity) document — an AccountManifest with records: []. */
  core: { fileId: string; messageId: number; sha: string; bytes: number }
  /** Collection name → durable ref. The `system/indexes.json` of V8 Fusion. */
  collections: Record<string, V8CollectionRef>
  /** Collections deleted since the previous entry — resurrection guards for
   * stale instances (a remote missing a collection we hold mirrors the drop). */
  drops?: string[]
  bytes: number
  recordCount: number
  updatedAt: string
  /** Fusion shape (admin display). */
  fusion: { shardCount: number; collectionCount: number }
}

/** Runtime guard for the V8 entry shape. */
export function isV8Entry(e: unknown): e is AccountEntryV8 {
  return (
    typeof e === 'object' &&
    e !== null &&
    (e as { format?: unknown }).format === 8 &&
    typeof (e as { messageId?: unknown }).messageId === 'number' &&
    typeof (e as { core?: unknown }).core === 'object' &&
    (e as { core?: unknown }).core !== null &&
    typeof (e as { collections?: unknown }).collections === 'object'
  )
}

/** Shape of the pinned account index (V4, legacy V6, V7 Ignis and V8 Fusion wire-compatible). */
export interface AccountIndex {
  cloudkv: true
  kind: 'account-index'
  version: 4 | 6 | 7 | 8
  exportedAt: string
  /**
   * V6 ref mode only: when the inline JSON would pass the 4096-char pin
   * budget, the pin text carries just this pointer and the full index
   * lives in a gzipped document (fetched transparently by readers).
   */
  mode?: 'inline' | 'ref'
  indexFileId?: string
  indexMessageId?: number
  /** `userId → entry`. */
  accounts: Record<string, AccountEntry>
}

/** Shape of a single account's manifest document. */
export interface AccountManifest {
  cloudkv: true
  kind: 'account-manifest'
  version: 4
  /** Which account this manifest belongs to (`usr_xxx` or `__system__`). */
  userId: string
  exportedAt: string
  user: unknown | null
  apiKeys: unknown[]
  records: unknown[]
  logs: unknown[]
  files: unknown[]
  shareTokens: unknown[]
  collectionNames: unknown[]
  telegramConfigs: unknown[]
  /** Present only on the __system__ manifest. */
  adminKeys?: unknown[]
  /**
   * Delete tombstones (`RecordTombstone[]`). Without these, a merge-based
   * multi-instance sync would resurrect deleted records/files. Absent on
   * manifests written before tombstones existed — readers must treat
   * undefined as [].
   */
  tombstones?: unknown[]
}

/**
 * Fetch + parse the pinned account index. Returns null if Telegram is not
 * configured, the pin is missing, or the pin is not ours (e.g. still a V3
 * full-state manifest — caller should fall back to fetchPinnedManifest).
 *
 * legacy V6 aware:
 *   - V6 inline pin → parse the JSON directly.
 *   - V6 ref pin → the full index lives in a gzipped document; download it
 *     (cached — index docs are immutable per rev) and parse that.
 *   - V4 pin → legacy parse (mixed entries are fine inside either shape).
 *
 * Perf: `opts.fresh` (default true) reads the pin with a REAL getChat. With
 * `{ fresh: false }` the 1.5s micro-cache serves read-freshness checks at
 * zero RTT when the pin text is unchanged (identical text = identical index
 * — the pin is edited in place, so text IS the rev).
 */
export interface FetchAccountIndexOpts {
  /** Read the pin fresh from Telegram (write paths). Default true. */
  fresh?: boolean
}

export async function fetchAccountIndex(
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
  opts?: FetchAccountIndexOpts,
): Promise<AccountIndex | null> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) return null
  const apiBase = resolveApiBase(botTokenOverride, botApiBaseUrlOverride)
  const chatKey = chatKeyFor(apiBase, chatId)
  const fresh = opts?.fresh !== false
  try {
    const chat = await getChatJson(apiBase, chatId, { fresh })
    if (!chat || !chat.ok || !chat.result) {
      if (!fresh) return null
      notePinCache(chatKey, chat, null, 0)
      return null
    }
    const pinned = chat.result.pinned_message
    if (!pinned) {
      if (!fresh) return null
      notePinCache(chatKey, chat, null, 0)
      return null
    }
    // The index is a TEXT message (small). If the pin is a document, it's a
    // V3 full-state manifest — not ours.
    const text = pinned.text ?? null
    if (!text) {
      if (!fresh) return null
      notePinCache(chatKey, chat, null, pinned.message_id)
      return null
    }

    // Micro-cache hit: same pin text ⇒ same index (docs are immutable per
    // fileId; the text carries the fileIds). Zero extra RTTs.
    const cached = pinCache.get(chatKey)
    if (
      cached &&
      cached.pinMessageId === pinned.message_id &&
      Date.now() - cached.at < PIN_CACHE_TTL_MS &&
      cached.chat?.result?.pinned_message?.text === text
    ) {
      perfCount('cache:pinTextHit')
      return cached.index
    }

    const parseIndexText = (raw: string): AccountIndex | null => {
      // Dual-marker read compat: current V8 writer first, then every legacy
      // generation (V6, V4) — pins written by older deployments keep parsing.
      if (raw.startsWith(ACCOUNT_INDEX_MARKER_V8)) {
        const json = raw.slice(ACCOUNT_INDEX_MARKER_V8.length).trim()
        try {
          return JSON.parse(json) as AccountIndex
        } catch {
          return null
        }
      }
      if (raw.startsWith(ACCOUNT_INDEX_MARKER_V6)) {
        const json = raw.slice(ACCOUNT_INDEX_MARKER_V6.length).trim()
        try {
          return JSON.parse(json) as AccountIndex
        } catch {
          return null
        }
      }
      if (raw.startsWith(ACCOUNT_INDEX_MARKER)) {
        const json = raw.slice(ACCOUNT_INDEX_MARKER.length).trim()
        try {
          return JSON.parse(json) as AccountIndex
        } catch {
          return null
        }
      }
      return null
    }

    let parsed = parseIndexText(text)
    if (parsed && parsed.mode === 'ref' && parsed.indexFileId) {
      const docText = await fetchIndexDocument(parsed.indexFileId, botTokenOverride, botApiBaseUrlOverride)
      if (!docText) {
        if (!fresh) return null
        notePinCache(chatKey, chat, null, pinned.message_id)
        return null
      }
      try {
        parsed = JSON.parse(docText) as AccountIndex
      } catch {
        parsed = null
      }
    }
    const valid =
      parsed && parsed.cloudkv === true && parsed.kind === 'account-index' && isIndexVersion(parsed.version)
    const index = valid ? parsed : null
    notePinCache(chatKey, chat, index, pinned.message_id)
    return index
  } catch (err) {
    console.error('[telegram] fetchAccountIndex error:', err)
    return null
  }
}

/**
 * Fresh-install variant used by the V6 sync: when the chat has NO pinned
 * message at all, return a synthetic EMPTY V6 index instead of null — the
 * first write on a fresh deployment must be able to pin the very first
 * index (the strict variant's null meant "unreadable, abort" and froze
 * fresh installs at register). Still returns null on transport failure or
 * a FOREIGN pin (never clobber a pin we don't own).
 */
export async function fetchAccountIndexAllowEmpty(
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<AccountIndex | null> {
  const strict = await fetchAccountIndex(chatIdOverride, botTokenOverride, botApiBaseUrlOverride)
  if (strict) return strict
  // Distinguish "no pin" from "unreadable": one direct getChat (micro-cached:
  // the strict fetch above just performed it — same tick, zero extra RTT).
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) return null
  const apiBase = resolveApiBase(botTokenOverride, botApiBaseUrlOverride)
  try {
    const chat = await getChatJson(apiBase, chatId, { fresh: false })
    if (!chat || !chat.ok || !chat.result) return null
    const pinned = chat.result.pinned_message
    // Foreign pin (not ours, not absent) → null (anti-clobber).
    if (pinned) return null
    // Genuinely no pin → fresh install: synthesize the empty index.
    return {
      cloudkv: true,
      kind: 'account-index',
      version: 6,
      exportedAt: new Date(0).toISOString(),
      accounts: {},
    }
  } catch {
    return null
  }
}

/** Small immutable-document cache for ref-mode index documents (by fileId). */
const indexDocCache = new Map<string, { text: string; at: number }>()
const INDEX_DOC_CACHE_TTL_MS = 10 * 60_000
const INDEX_DOC_CACHE_MAX = 8

// ─── getChat micro-cache + single-flight (read-freshness fast path) ──────────
//
// getChat is the pin-freshness primitive: auth slow path, maybeRehydrate,
// the V7 sync, the pin edit, and the post-pin verify ALL call it. Without
// deduplication, one HTTP request could fire 3-4 sequential getChats (each
// a full Vercel↔Telegram RTT) — measured as the dominant cost of warm GETs.
//
// The index pin is edited IN PLACE (same message id, new text), so the pin
// TEXT is the rev: identical text = identical index. We cache the parsed
// index per (chat, pin text) for a short window (1.5s — the same freshness
// window maybeRehydrate's 2s guard already accepts) and single-flight
// concurrent getChats so N concurrent reads pay ONE RTT.
//
// Write paths (sync / migration / compaction / pin / verify) always pass
// `fresh: true` (default) — they must see the pin as it is NOW.

interface PinCacheEntry {
  at: number
  /** Last getChat result for this chat (null = unreadable/missing). */
  chat: GetChatResult | null
  /** Parsed index when the pin text is one of ours; else null. */
  index: AccountIndex | null
  /** Pinned message id (0 = none seen). */
  pinMessageId: number
}

const PIN_CACHE_TTL_MS = Number(process.env.TELEGRAM_PIN_CACHE_TTL_MS ?? 1500)
const pinCache = new Map<string, PinCacheEntry>()
const PIN_CACHE_MAX = 4

/** In-flight getChat dedupe (per chat key) — concurrent readers share ONE RTT. */
const getChatInFlight = new Map<string, Promise<GetChatResult | null>>()

function chatKeyFor(apiBase: string, chatId: string): string {
  return `${apiBase}|${chatId}`
}

function notePinCache(
  chatKey: string,
  chat: GetChatResult | null,
  index: AccountIndex | null,
  pinMessageId: number,
): void {
  pinCache.set(chatKey, { at: Date.now(), chat, index, pinMessageId })
  if (pinCache.size > PIN_CACHE_MAX) {
    const oldest = pinCache.keys().next()
    if (!oldest.done) pinCache.delete(oldest.value)
  }
}

/** Drop the micro-cache for a chat (after we pin/edit the index ourselves). */
function invalidatePinCache(apiBase: string, chatId: string): void {
  pinCache.delete(chatKeyFor(apiBase, chatId))
}

async function getChatJson(
  apiBase: string,
  chatId: string,
  opts?: { fresh?: boolean },
): Promise<GetChatResult | null> {
  const chatKey = chatKeyFor(apiBase, chatId)
  // In-flight sharing runs BEFORE the fresh check: an in-flight getChat is a
  // LIVE network call — sharing it never violates freshness (the micro-cache
  // only serves COMPLETED results via the early-return below). Without this,
  // a post-mutation read-your-writes fan-out (fresh=1) fired N parallel
  // getChats for the same chat.
  const inFlight = getChatInFlight.get(chatKey)
  if (inFlight) {
    perfCount('cache:getChatShared')
    return inFlight
  }
  if (!opts?.fresh) {
    const hit = pinCache.get(chatKey)
    if (hit && Date.now() - hit.at < PIN_CACHE_TTL_MS) {
      perfCount('cache:pinMicroHit')
      return hit.chat
    }
  }
  const url = `${apiBase}/getChat?chat_id=${encodeURIComponent(chatId)}`
  const p = (async () => (await getBotJson(url)) as GetChatResult | null)()
  getChatInFlight.set(chatKey, p)
  try {
    return await p
  } finally {
    getChatInFlight.delete(chatKey)
  }
}

/** The pinned message id last observed for a chat (sync passes it to the
 * pin edit so the pin flow skips its discovery getChat — 1 RTT per write). */
export function lastSeenPinMessageId(chatIdOverride?: string): number | null {
  if (pinCache.size === 0) return null
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  for (const [key, entry] of pinCache.entries()) {
    if (key.endsWith(`|${chatId}`) && entry.chat?.ok && entry.pinMessageId > 0) {
      return entry.pinMessageId
    }
  }
  return null
}


async function fetchIndexDocument(
  fileId: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<string | null> {
  const hit = indexDocCache.get(fileId)
  if (hit && Date.now() - hit.at < INDEX_DOC_CACHE_TTL_MS) return hit.text
  const text = await downloadJsonDocument(fileId, botTokenOverride, botApiBaseUrlOverride)
  if (text === null) return null
  if (indexDocCache.size >= INDEX_DOC_CACHE_MAX) {
    const oldest = indexDocCache.keys().next()
    if (!oldest.done) indexDocCache.delete(oldest.value)
  }
  indexDocCache.set(fileId, { text, at: Date.now() })
  return text
}

/**
 * Per-instance index-edit lock. The pinned index is a single shared message:
 * two concurrent edits from THIS instance can interleave (fetch by A, fetch
 * by B, edit by A, edit by B — B's edit silently reverts A's entry change).
 * Serializing all pin edits on one instance removes that entire class.
 * Cross-instance races are handled by the sync-level verify + repair loops.
 */
let indexPinLock: Promise<unknown> = Promise.resolve()
export function withIndexPinLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = indexPinLock.then(fn, fn)
  indexPinLock = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/**
 * Write (or overwrite) the pinned account index. Replaces whatever is
 * currently pinned (including a V3 full-state document — that message stays in
 * the chat history but is no longer pinned). Returns the new pinned message_id
 * or null on failure.
 *
 * legacy V6: when the serialized index would exceed the inline pin budget
 * (Telegram text messages cap at 4096 chars — production was already at
 * 3977), the full index is uploaded as a gzipped document and the pin text
 * carries only a constant-size pointer to it. Readers resolve both shapes.
 */
export interface PinAccountIndexOpts {
  /**
   * Skip the pin-discovery getChat: the caller (the V7/V6 sync) fetched the
   * index moments ago and knows which message holds the pin. Saves one full
   * Telegram RTT per durable write. Falls back to the discovery flow when
   * the direct edit fails (pin moved / deleted / foreign).
   */
  assumePinnedMessageId?: number
  /**
   * OUT-param: set to true when the pin was updated via the FAST-PATH
   * direct editMessageText on the known pin message — Telegram's own
   * atomic confirmation that the tip now holds EXACTLY this index. The
   * V8 sync uses it to skip the redundant verify tip-fetch (2 RTTs of
   * re-downloading what was just successfully written). Discovery-mode
   * and ref-mode pins do NOT set it (the caller keeps its verify pass).
   */
  confirmedFastEdit?: boolean
}

export async function pinAccountIndex(
  index: AccountIndex,
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
  opts?: PinAccountIndexOpts,
): Promise<number | null> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) return null
  const apiBase = resolveApiBase(botTokenOverride, botApiBaseUrlOverride)

  return withIndexPinLock(async () => {
    let text: string
    const body = JSON.stringify(index)
    if (body.length + ACCOUNT_INDEX_MARKER_V8.length > INDEX_INLINE_CHAR_BUDGET) {
      // REF MODE: upload the full index as a document, pin the pointer.
      const sent = await sendGzippedJsonDocument(
        body,
        'onyxbase-v8-index.json.gz',
        ACCOUNT_INDEX_DOC_MARKER_V8,
        chatIdOverride,
        botTokenOverride,
        botApiBaseUrlOverride,
      )
      if (!sent) {
        console.error('[telegram] pinAccountIndex: ref-mode index document upload failed')
        return null
      }
      const pointer: AccountIndex = {
        cloudkv: true,
        kind: 'account-index',
        version: 8,
        mode: 'ref',
        exportedAt: index.exportedAt,
        indexFileId: sent.fileId,
        indexMessageId: sent.messageId,
        accounts: {},
      }
      text = `${ACCOUNT_INDEX_MARKER_V8}\n${JSON.stringify(pointer)}`
    } else {
      // INLINE MODE (small indexes stay a single cheap text pin).
      // V4-era payloads keep their legacy marker (never rewrite history);
      // every current generation (V6+/V8) writes the V8 marker.
      const marker = index.version >= 6 ? ACCOUNT_INDEX_MARKER_V8 : ACCOUNT_INDEX_MARKER
      const inline: AccountIndex = { ...index, mode: 'inline' }
      delete (inline as Partial<AccountIndex>).indexFileId
      delete (inline as Partial<AccountIndex>).indexMessageId
      text = `${marker}\n${JSON.stringify(inline)}`
    }
    try {
      // ── FAST PATH: direct edit on the known pin (−1 getChat RTT) ──────────
      // The sync fetched the index (getChat) < 1s ago and passes the pin's
      // message id. The edit itself is serialized by the index pin lock, so
      // the id cannot go stale within this instance between fetch and edit.
      if (opts?.assumePinnedMessageId) {
        const editData = await postBotJson(`${apiBase}/editMessageText`, {
          chat_id: chatId,
          message_id: opts.assumePinnedMessageId,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        })
        if (editData?.ok) {
          invalidatePinCache(apiBase, chatId)
          if (opts) opts.confirmedFastEdit = true
          return opts.assumePinnedMessageId
        }
        // "Message is not modified" = the pin already holds this content
        // (converged retry / duplicate sync) — that IS success. The pin
        // text equals ours byte-for-byte — treat as atomic confirmation.
        if (editData && /message is not modified/i.test(editData.description ?? '')) {
          invalidatePinCache(apiBase, chatId)
          if (opts) opts.confirmedFastEdit = true
          return opts.assumePinnedMessageId
        }
        // Pin moved/deleted — fall through to discovery below.
      }
      const chat = (await getBotJson(`${apiBase}/getChat?chat_id=${encodeURIComponent(chatId)}`)) as GetChatResult | null
      const pinned = chat?.result?.pinned_message
      const pinnedText = pinned?.text ?? null
      const pinnedIsOurIndex =
        !!pinned &&
        !!pinnedText &&
        (pinnedText.startsWith(ACCOUNT_INDEX_MARKER_V8) ||
          pinnedText.startsWith(ACCOUNT_INDEX_MARKER_V6) ||
          pinnedText.startsWith(ACCOUNT_INDEX_MARKER))
      if (pinnedIsOurIndex && pinned) {
        const editData = await postBotJson(`${apiBase}/editMessageText`, {
          chat_id: chatId,
          message_id: pinned.message_id,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        })
        if (editData?.ok) {
          invalidatePinCache(apiBase, chatId)
          return pinned.message_id
        }
        // "Message is not modified" means the pin already holds exactly this
        // content (converged retry / duplicate sync) — that IS success. Without
        // this we fall through to send+pin spam on every duplicate sync.
        if (editData && /message is not modified/i.test(editData.description ?? '')) {
          invalidatePinCache(apiBase, chatId)
          return pinned.message_id
        }
        // Flooded edit: STILL try the send+pin fallback below. Same-message
        // edits and fresh sends often sit in different Telegram buckets — an
        // edit-ban (escalated after hammering one message) usually still
        // allows sends. If the send also floods, we fail fast there.
      }
      const sendData = await postBotJson(`${apiBase}/sendMessage`, {
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      })
      if (!sendData?.ok || !sendData.result) {
        console.error('[telegram] pinAccountIndex sendMessage failed:', sendData?.description)
        return null
      }
      const newMessageId = (sendData.result as { message_id: number }).message_id
      const pinData = await postBotJson(`${apiBase}/pinChatMessage`, {
        chat_id: chatId,
        message_id: newMessageId,
        disable_notification: true,
      })
      if (!pinData?.ok) console.warn('[telegram] pinAccountIndex pinChatMessage failed:', pinData?.description)
      invalidatePinCache(apiBase, chatId)
      return newMessageId
    } catch (err) {
      console.error('[telegram] pinAccountIndex error:', err)
      return null
    }
  })
}

/**
 * POST a multipart form (sendDocument). SINGLE attempt — on 429 fail fast
 * to the caller (no in-request sleep; the throttle window is armed and the
 * sync/backstop/client retry owns the wait). A generous 60s abort cap
 * protects callers that hold locks across the upload (the index pin lock):
 * "no timeout for large uploads" must never become "hang forever".
 */
async function sendDocumentWithRetry(
  apiBase: string,
  buildForm: () => FormData,
): Promise<{ message_id: number; document?: { file_id: string } } | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // Raw fetch (no 5s timeout) — multi-MB uploads need time, but the
      // 60s AbortController cap guarantees the promise always settles.
      const controller = new AbortController()
      const cap = setTimeout(() => controller.abort(), 60_000)
      let sendRes: Response
      try {
        sendRes = await breakerFetch(`${apiBase}/sendDocument`, {
          method: 'POST',
          body: buildForm(),
          signal: controller.signal,
        })
      } finally {
        clearTimeout(cap)
      }
      const sendData = (await sendRes.json().catch(() => null)) as {
        ok: boolean
        description?: string
        result?: { message_id: number; document?: { file_id: string } }
      } | null
      if (!sendData) return null
      if (sendData.ok && sendData.result?.document) return sendData.result
      // FLOOD-SAFE: no in-request 429 sleep (see getBotJson) — fail fast,
      // the throttle window is armed and the caller retries after it.
      if (sendRes.status === 429) console.warn('[telegram] sendDocument 429 — failing fast (throttle armed)')
      else console.error('[telegram] sendDocument failed:', sendData.description)
      return null
    } catch (err) {
      console.error('[telegram] sendDocument error:', err)
      return null
    }
  }
  return null
}

/** sha256 hex of a string (canonical-change detection for manifests). */
export function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex')
}

/**
 * legacy V6 transport: upload an arbitrary JSON payload as a GZIPPED
 * Telegram document (chunk shards, deltas, ref-mode index docs). Small
 * bodies upload in well under a second — this is the ONLY upload a durable
 * V6 write performs (the multi-MB base chunks are rewritten by background
 * compaction, never by the request path).
 */
export async function sendGzippedJsonDocument(
  json: string,
  fileName: string,
  caption: string,
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<{ messageId: number; fileId: string; bytes: number } | null> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) return null
  const apiBase = resolveApiBase(botTokenOverride, botApiBaseUrlOverride)
  let bytes = 0
  const buildForm = () => {
    const payload = gzipSync(Buffer.from(json, 'utf-8'))
    bytes = payload.length
    // Copy into a plain Uint8Array: Node's Buffer type is not a valid
    // BlobPart under lib.dom's stricter ArrayBufferView typing.
    const blob = new Blob([new Uint8Array(payload)], { type: 'application/gzip' })
    const form = new FormData()
    form.append('chat_id', chatId)
    form.append('document', blob, fileName)
    form.append('caption', caption.slice(0, 1024))
    form.append('disable_notification', 'true')
    return form
  }
  const result = await sendDocumentWithRetry(apiBase, buildForm)
  if (!result || !result.document) return null
  return { messageId: result.message_id, fileId: result.document.file_id, bytes }
}

/**
 * V7 'Ignis' transport: upload an arbitrary BINARY payload (raw SSTable
 * segment bytes) as a GZIPPED Telegram document. Same contract as
 * sendGzippedJsonDocument but byte-level — the LSM segment format is the
 * IgnisDB SSTable layout, not JSON.
 */
export async function sendGzippedDocument(
  raw: Buffer,
  fileName: string,
  caption: string,
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<{ messageId: number; fileId: string; bytes: number } | null> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) return null
  const apiBase = resolveApiBase(botTokenOverride, botApiBaseUrlOverride)
  let bytes = 0
  const buildForm = () => {
    const payload = gzipSync(raw)
    bytes = payload.length
    // Copy into a plain Uint8Array: Node's Buffer type is not a valid
    // BlobPart under lib.dom's stricter ArrayBufferView typing.
    const blob = new Blob([new Uint8Array(payload)], { type: 'application/gzip' })
    const form = new FormData()
    form.append('chat_id', chatId)
    form.append('document', blob, fileName)
    form.append('caption', caption.slice(0, 1024))
    form.append('disable_notification', 'true')
    return form
  }
  const result = await sendDocumentWithRetry(apiBase, buildForm)
  if (!result || !result.document) return null
  return { messageId: result.message_id, fileId: result.document.file_id, bytes }
}

/**
 * V7 'Ignis' transport: download + gunzip a document to its raw BYTES (the
 * binary sibling of downloadJsonDocument — gzip detected by magic bytes).
 */
export async function downloadDocumentBytes(
  fileId: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<Buffer | null> {
  try {
    // URL-cached getFile (55-min TTL — Telegram download URLs live ~1h):
    // the uncached variant made EVERY doc download pay 2 Telegram RTTs
    // (getFile + fetch) even for files this instance downloaded seconds ago
    // — rehydrates, verify rounds and auth slow-path all re-paid it. Warm
    // downloads now cost ONE RTT.
    const dl = await getCachedFileDownloadUrl(fileId, botTokenOverride, botApiBaseUrlOverride)
    if (!dl) {
      console.error('[telegram] downloadDocumentBytes: getFile failed for', fileId)
      return null
    }
    const fileRes = await fetchWithTimeout(dl.url)
    if (!fileRes.ok) {
      console.error('[telegram] downloadDocumentBytes: download failed', fileRes.status)
      return null
    }
    const buf = Buffer.from(await fileRes.arrayBuffer())
    const isGzip = buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b
    return isGzip ? gunzipSync(buf) : buf
  } catch (err) {
    console.error('[telegram] downloadDocumentBytes error:', err)
    return null
  }
}

/**
 * Canonical content hash of an account manifest: everything EXCEPT the
 * volatile `exportedAt` timestamp and the append-only audit `logs` (which
 * grow on every request and must not force re-pins by themselves — log
 * entries still ride along on the next content pin, seconds later).
 * Two builds of unchanged memory hash identically (deterministic field +
 * array order through the store round-trip).
 */
export function manifestContentSha(m: AccountManifest): string {
  const { exportedAt: _exportedAt, logs: _logs, ...rest } = m as AccountManifest & {
    exportedAt?: unknown
    logs?: unknown
  }
  void _exportedAt
  void _logs
  return sha256Hex(JSON.stringify(rest))
}

/**
 * Send (or replace) a single account's manifest document. Returns the new
 * message_id + file_id, or null on failure. Does NOT touch the pinned index —
 * the caller must update the index afterwards via pinAccountIndex.
 *
 * If `replaceMessageId` is supplied, that old message is deleted first
 * (Telegram has no editMessageDocument for arbitrary files). The new message is
 * NOT pinned (only the index is pinned in V4).
 */
export async function sendAccountManifest(
  manifest: AccountManifest,
  replaceMessageId?: number,
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<{ messageId: number; fileId: string; bytes: number; sha: string } | null> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) return null
  const apiBase = resolveApiBase(botTokenOverride, botApiBaseUrlOverride)
  const json = JSON.stringify(manifest)
  const sha = manifestContentSha(manifest)
  const caption = `${ACCOUNT_MANIFEST_MARKER}\nuserId=${manifest.userId}`
  try {
    // Delete the previous version of this account's manifest (if any).
    if (replaceMessageId) {
      try {
        await fetchWithTimeout(`${apiBase}/deleteMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, message_id: replaceMessageId }),
        })
      } catch {
        /* swallow — stale message will be orphaned, not fatal */
      }
    }
    // GZIP the manifest: 1.5MB JSON -> ~150KB. Big-manifest uploads were
    // timing out in streaks (Vercel<->Telegram route flakiness hits large
    // bodies hardest); 10x smaller bodies upload in ~1s instead of ~8s.
    // Readers detect gzip by magic bytes (back-compat: raw JSON still parses).
    const fileName = `onyxbase-account-${manifest.userId}.json.gz`
    let bytes = 0
    const buildForm = () => {
      const payload = gzipSync(Buffer.from(json, 'utf-8'))
      bytes = payload.length
      // Copy into a plain Uint8Array: Node's Buffer type is not a valid
      // BlobPart under lib.dom's stricter ArrayBufferView typing.
      const blob = new Blob([new Uint8Array(payload)], { type: 'application/gzip' })
      const form = new FormData()
      form.append('chat_id', chatId)
      form.append('document', blob, fileName)
      form.append('caption', caption.slice(0, 1024))
      form.append('disable_notification', 'true')
      return form
    }
    const result = await sendDocumentWithRetry(apiBase, buildForm)
    if (!result || !result.document) return null
    return {
      messageId: result.message_id,
      fileId: result.document.file_id,
      bytes,
      sha,
    }
  } catch (err) {
    console.error('[telegram] sendAccountManifest error:', err)
    return null
  }
}

/**
 * Upload one LARGE KV value as its own Telegram document (awaited by the
 * caller — unlike the fire-and-forget per-key text messages, large values
 * MUST be confirmed durable because the manifest only keeps the file_id
 * reference). Returns message/file ids, or null on failure.
 */
export async function sendLargeValueDocument(
  valueJson: string,
  label: string,
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<{ messageId: number; fileId: string; bytes: number } | null> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) return null
  const apiBase = resolveApiBase(botTokenOverride, botApiBaseUrlOverride)
  const bytes = Buffer.byteLength(valueJson, 'utf-8')
  try {
    const buildForm = () => {
      const blob = new Blob([Buffer.from(valueJson, 'utf-8')], { type: 'application/json' })
      const form = new FormData()
      form.append('chat_id', chatId)
      form.append('document', blob, `onyxbase-value-${Date.now()}.json`)
      form.append('caption', `CLOUDKV_LARGE_VALUE\n${label}`.slice(0, 1024))
      form.append('disable_notification', 'true')
      return form
    }
    const result = await sendDocumentWithRetry(apiBase, buildForm)
    if (!result || !result.document) return null
    return {
      messageId: result.message_id,
      fileId: result.document.file_id,
      bytes,
    }
  } catch (err) {
    console.error('[telegram] sendLargeValueDocument error:', err)
    return null
  }
}

/**
 * Download a JSON document by file_id (manifests, large values) and return
 * its raw text, or null on failure. Shared by fetchAccountManifest and
 * large-value ref resolution.
 */
export async function downloadJsonDocument(
  fileId: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<string | null> {
  try {
    // URL-cached getFile (55-min TTL — Telegram download URLs live ~1h):
    // the uncached variant made EVERY doc download pay 2 Telegram RTTs
    // (getFile + fetch) even for files this instance downloaded seconds ago
    // — cold GETs, rehydrates and verify rounds all re-paid it. Warm
    // downloads now cost ONE RTT.
    const dl = await getCachedFileDownloadUrl(fileId, botTokenOverride, botApiBaseUrlOverride)
    if (!dl) {
      console.error('[telegram] downloadJsonDocument: getFile failed for', fileId)
      return null
    }
    const fileRes = await fetchWithTimeout(dl.url)
    if (!fileRes.ok) {
      console.error('[telegram] downloadJsonDocument: download failed', fileRes.status)
      return null
    }
    const buf = Buffer.from(await fileRes.arrayBuffer())
    const isGzip = buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b
    return (isGzip ? gunzipSync(buf) : buf).toString('utf-8')
  } catch (err) {
    console.error('[telegram] downloadJsonDocument error:', err)
    return null
  }
}

/**
 * Delete any Telegram message by id (manifest docs, value docs, KV messages).
 * Best-effort — returns false instead of throwing. Used for superseded-doc
 * cleanup AFTER the replacement is pinned (never before).
 */
export async function deleteTelegramMessage(
  messageId: number,
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<boolean> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) return false
  const apiBase = resolveApiBase(botTokenOverride, botApiBaseUrlOverride)
  try {
    const res = await fetchWithTimeout(`${apiBase}/deleteMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
    })
    const data = (await res.json()) as { ok: boolean }
    return data.ok === true
  } catch {
    return false
  }
}

/**
 * Best-effort QUIET delete for superseded-doc cleanup (the V7 sync/compaction
 * paths). Three guarantees vs the raw delete:
 *
 *   1. Skipped outright while a throttle window is live — calling into a live
 *      window re-violates the chat's limit and EXTENDS it, starving the next
 *      real write. Dropping the cleanup is harmless: the doc is already
 *      unreferenced garbage (compaction sweeps it later).
 *   2. A 429 it still hits does NOT arm the shared window and does NOT count
 *      toward the breaker (the cleanup-poison cascade — see suppressThrottleArm).
 *   3. Never throws — same best-effort contract as deleteTelegramMessage.
 */
export async function deleteTelegramMessageQuiet(
  messageId: number,
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<boolean> {
  if (!messageId) return false
  if (throttleYieldMs() > 0) {
    perfCount('tg:cleanupSkippedThrottle')
    return false
  }
  suppressThrottleArm++
  try {
    return await deleteTelegramMessage(messageId, chatIdOverride, botTokenOverride, botApiBaseUrlOverride)
  } finally {
    suppressThrottleArm--
  }
}

/**
 * Fetch + parse a single account's manifest document by its message_id +
 * file_id (both tracked in the pinned index). Returns null if the message is
 * gone or the download fails.
 */
export async function fetchAccountManifest(
  fileId: string,
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<AccountManifest | null> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) return null
  try {
    const text = await downloadJsonDocument(fileId, botTokenOverride, botApiBaseUrlOverride)
    if (text === null) return null
    const parsed = JSON.parse(text) as AccountManifest
    if (parsed.cloudkv !== true || parsed.kind !== 'account-manifest' || parsed.version !== 4) return null
    return parsed
  } catch (err) {
    console.error('[telegram] fetchAccountManifest error:', err)
    return null
  }
}

/**
 * Health check used by the dashboard status panel. Calls getChat to verify the
 * bot can actually reach the configured chat (without sending a message) and
 * returns the Telegram error description on failure so the UI can surface
 * actionable guidance (e.g. "start the bot first").
 *
 * If `chatIdOverride` is supplied, validates that specific chat ID (used for
 * per-user custom chat IDs). Otherwise validates the env default.
 */
export async function pingTelegram(chatIdOverride?: string, botTokenOverride?: string, botApiBaseUrlOverride?: string): Promise<{
  ok: boolean
  chatId: string
  chatType?: string
  error?: string
}> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  const botToken = resolveBotToken(botTokenOverride)
  if (!botToken || !chatId) {
    return { ok: false, chatId, error: 'Not configured (bot token or chat ID missing).' }
  }
  try {
    const apiBase = resolveApiBase(botTokenOverride, botApiBaseUrlOverride)
    const meRes = await fetchWithTimeout(`${apiBase}/getMe`)
    const me = (await meRes.json()) as { ok: boolean; result?: { username: string }; description?: string }
    if (!me.ok) return { ok: false, chatId, error: `Bot token rejected: ${me.description || 'unknown error'}.` }

    const chatRes = await fetchWithTimeout(`${apiBase}/getChat?chat_id=${chatId}`)
    const chat = (await chatRes.json()) as {
      ok: boolean
      result?: { type: string; title?: string; username?: string }
      description?: string
    }
    if (!chat.ok) {
      // SECURITY: do NOT echo the bot @username, the chat ID, or the chat
      // title into the error — these are operator secrets. Surface only the
      // generic Telegram reason (e.g. "Bad Request: chat not found") plus
      // actionable guidance.
      return {
        ok: false,
        chatId,
        error: chat.description || 'Chat is not reachable by this bot.',
      }
    }
    return {
      ok: true,
      chatId,
      chatType: chat.result?.type,
    }
  } catch {
    // Don't leak the Bot API origin (could be a private local server URL).
    return { ok: false, chatId, error: 'Network error reaching the Telegram Bot API.' }
  }
}

// ─── File storage (documents up to 2 GB) ─────────────────────────────────────
//
// Files are uploaded to Telegram via `sendDocument` (multipart/form-data) and
// stored as Telegram messages. We keep the returned `file_id` so we can later
// call `getFile` to resolve a fresh, temporary download URL — exactly the
// "file-to-link proxy" pattern: the public permanent link hits our server, we
// fetch a fresh URL from Telegram behind the scenes, and pipe the byte stream
// straight back to the user. The Telegram download URL is never exposed.
//
// NOTE on limits:
//   - Cloud Bot API (api.telegram.org, the default): uploads capped at 50 MB,
//     `getFile` downloads capped at 20 MB.
//   - Local Bot API server (self-hosted, optional): both limits raised to 2 GB.
// The app enforces the right limit based on which backend is configured, so the
// user gets a clear "file too large" error BEFORE we waste a round-trip to
// Telegram.

export interface SentDocument {
  messageId: number
  fileId: string
  fileUniqueId: string
  fileName: string | null
  mimeType: string | null
  fileSize: number | null
}

/** Result of `sendDocumentFile` — either success (with the document) or a structured failure with a human-readable error. */
export type SendDocumentResult =
  | { ok: true; document: SentDocument }
  | { ok: false; error: string }

/**
 * Upload a file (as a Blob/Buffer + filename + mime) to a Telegram chat using
 * `sendDocument`. Returns the message id + the Telegram file_id we need to
 * re-fetch the file later. The file is sent with `disable_notification` so it
 * doesn't spam the chat.
 *
 * Returns `{ ok: false, error }` (NOT null) on failure, with the ACTUAL Telegram
 * error description surfaced — so callers can show the user the real reason
 * (e.g. "Unauthorized", "chat not found") instead of a misleading guess.
 */
export async function sendDocumentFile(
  payload: {
    file: Blob
    fileName: string
    mimeType: string
    caption?: string
  },
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<SendDocumentResult> {
  const chatId = chatIdOverride ?? ENV_CHAT_ID
  if (!isTelegramConfigured(chatId, botTokenOverride)) {
    return { ok: false, error: 'Telegram is not configured (missing bot token or chat ID).' }
  }
  const apiBase = resolveApiBase(botTokenOverride, botApiBaseUrlOverride)

  try {
    const form = new FormData()
    form.append('chat_id', chatId)
    form.append('document', payload.file, payload.fileName)
    form.append('disable_notification', 'true')
    if (payload.caption) form.append('caption', payload.caption.slice(0, 1024))

    // No artificial timeout on uploads — large files legitimately take a while.
    const res = await breakerFetch(`${apiBase}/sendDocument`, {
      method: 'POST',
      body: form,
    })
    const data = (await res.json()) as {
      ok: boolean
      description?: string
      result?: {
        message_id: number
        document?: {
          file_id: string
          file_unique_id: string
          file_name?: string
          mime_type?: string
          file_size?: number
        }
      }
    }
    if (!data.ok || !data.result?.document) {
      const desc = data.description || 'unknown error'
      // Surface Telegram's actual error so the user knows the real cause
      // (e.g. "Unauthorized" for a bad token, "Bad Request: CHAT_ID_INVALID"
      // for an unreachable chat) — NOT a misleading "50 MB limit" guess.
      return { ok: false, error: `Telegram rejected the upload: ${desc}` }
    }
    const doc = data.result.document
    return {
      ok: true,
      document: {
        messageId: data.result.message_id,
        fileId: doc.file_id,
        fileUniqueId: doc.file_unique_id,
        fileName: doc.file_name ?? null,
        mimeType: doc.mime_type ?? null,
        fileSize: doc.file_size ?? null,
      },
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unknown error'
    return { ok: false, error: `Network error reaching Telegram: ${msg}` }
  }
}

/**
 * Resolve a fresh, temporary download URL for a Telegram file via `getFile`.
 * The returned URL is valid for at least 1 hour. Our download proxy calls this
 * on every request so links stay permanent from the user's point of view.
 */
export async function getFileDownloadUrl(
  fileId: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<{ url: string; fileSize: number | null } | null> {
  const botToken = resolveBotToken(botTokenOverride)
  if (!botToken) return null
  const apiBase = resolveApiBase(botTokenOverride, botApiBaseUrlOverride)
  const fileBase = resolveBotApiOrigin(botApiBaseUrlOverride)

  // Single attempt on 429s (fail fast — see getBotJson); transport blips
  // still get attempt 2 via the catch below.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchWithTimeout(
        `${apiBase}/getFile?file_id=${encodeURIComponent(fileId)}`,
      )
      const data = (await res.json()) as {
        ok: boolean
        description?: string
        result?: { file_path?: string; file_size?: number }
      }
      if (data.ok && data.result?.file_path) {
        // Download URL format: <origin>/file/bot<token>/<file_path>
        // Works for both cloud (api.telegram.org) and local Bot API servers.
        return {
          url: `${fileBase}/file/bot${botToken}/${data.result.file_path}`,
          fileSize: data.result.file_size ?? null,
        }
      }
      // FLOOD-SAFE: no in-request 429 sleep (see getBotJson).
      console.error('[telegram] getFile failed:', data.description)
      return null
    } catch (err) {
      if (attempt === 0) continue
      console.error('[telegram] getFile error:', err)
      return null
    }
  }
  return null
}

// ─── getFile URL cache (anti-spam for Telegram) ──────────────────────────────
//
// Telegram's `getFile` returns a temporary download URL that stays valid for
// ~1 hour. If we called `getFile` on EVERY download request, we would spam the
// Telegram API — exactly what we want to avoid. So we cache the resolved URL
// per (botToken, fileId) pair for 55 minutes (just under Telegram's 1-hour
// expiry, with a safety buffer). Within that window, every download reuses the
// cached URL and makes ZERO calls to Telegram. The cache is process-local and
// in-memory — good enough for a single-instance deployment.
//
// This is the server-side half of the "only request a new link when the user
// taps the button" design: even if many users download the same file, or the
// same user downloads repeatedly, Telegram only sees ONE getFile call per hour
// per file.

interface CachedFileUrl {
  url: string
  fileSize: number | null
  /** Epoch-ms timestamp at which this cached URL stops being valid. */
  expiresAt: number
}

/** 55 minutes — just under Telegram's ~1-hour URL expiry, with a safety buffer. */
const FILE_URL_CACHE_TTL_MS = 55 * 60 * 1000

/** Keyed by `${botTokenFingerprint}:${fileId}` to keep server/custom bots apart. */
const fileUrlCache = new Map<string, CachedFileUrl>()

/** Short, non-reversible fingerprint of the bot token + API backend so we can key the cache by it without storing the raw token. */
function tokenFingerprint(botTokenOverride?: string, botApiBaseUrlOverride?: string): string {
  const t = resolveBotToken(botTokenOverride)
  // First + last 4 chars is enough to distinguish bots without leaking the full secret.
  const tf = t ? `${t.slice(0, 4)}…${t.slice(-4)}` : 'none'
  // Include a fingerprint of the API backend so cloud and local server URLs
  // don't collide in the cache (a file_id from the cloud API is NOT the same
  // as one from a local Bot API server, even for the same bot token).
  const uf = isUsingLocalBotApi(botApiBaseUrlOverride)
    ? resolveEffectiveBotApiUrl(botApiBaseUrlOverride).replace(/^https?:\/\//, '').slice(0, 20)
    : 'cloud'
  return `${uf}:${tf}`
}

/**
 * Return a download URL for a Telegram file, hitting the in-memory cache when
 * possible. Only calls Telegram's `getFile` when no cached URL exists OR the
 * cached URL is within 5 minutes of expiry (proactive refresh to avoid serving
 * a URL that's about to die). This is what the download proxy and the
 * "Get link" endpoint should call — NEVER the raw `getFileDownloadUrl`.
 */
export async function getCachedFileDownloadUrl(
  fileId: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<{ url: string; fileSize: number | null; expiresAt: number } | null> {
  const cacheKey = `${tokenFingerprint(botTokenOverride, botApiBaseUrlOverride)}:${fileId}`
  const now = Date.now()
  const cached = fileUrlCache.get(cacheKey)

  // Cache hit AND not within the 5-minute pre-expiry refresh window.
  if (cached && cached.expiresAt - now > 5 * 60 * 1000) {
    return { url: cached.url, fileSize: cached.fileSize, expiresAt: cached.expiresAt }
  }

  // Cache miss or about to expire → call Telegram for a fresh URL.
  const fresh = await getFileDownloadUrl(fileId, botTokenOverride, botApiBaseUrlOverride)
  if (!fresh) return null

  const entry: CachedFileUrl = {
    url: fresh.url,
    fileSize: fresh.fileSize,
    expiresAt: now + FILE_URL_CACHE_TTL_MS,
  }
  fileUrlCache.set(cacheKey, entry)
  return { url: entry.url, fileSize: entry.fileSize, expiresAt: entry.expiresAt }
}

/**
 * Return the Telegram DIRECT download URL (`https://api.telegram.org/file/bot…/…`)
 * for a file, with the same caching semantics as `getCachedFileDownloadUrl`.
 *
 * This is the "give me Telegram's cloud link" function: the URL it returns is
 * the RAW Telegram URL (with the bot token embedded in the path). Telegram
 * revokes it after ~1 hour. The caller is responsible for surfacing this as a
 * time-limited link — never cache it client-side for more than ~1 hour.
 *
 * Used by the POST /api/files/[id]/link endpoint so the UI can show the user
 * the actual Telegram cloud link (instead of a proxied URL on our origin).
 */
export async function getCachedTelegramDirectUrl(
  fileId: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<{ url: string; fileSize: number | null; expiresAt: number } | null> {
  // Same cache, same semantics — the cached URL IS the Telegram direct URL.
  return getCachedFileDownloadUrl(fileId, botTokenOverride, botApiBaseUrlOverride)
}

/**
 * Drop a file's cached download URL (e.g. after the file is deleted, or when
 * the user explicitly requests a fresh link via the "Get link" button). The
 * next `getCachedFileDownloadUrl` call will re-fetch from Telegram.
 */
export function invalidateCachedFileUrl(fileId: string, botTokenOverride?: string, botApiBaseUrlOverride?: string): void {
  const cacheKey = `${tokenFingerprint(botTokenOverride, botApiBaseUrlOverride)}:${fileId}`
  fileUrlCache.delete(cacheKey)
}

/** Delete the Telegram message that holds a stored file (cleanup on delete). */
export async function deleteFileMessage(
  messageId: number,
  chatIdOverride?: string,
  botTokenOverride?: string,
  botApiBaseUrlOverride?: string,
): Promise<boolean> {
  // Reuses the same deleteMessage call as KV messages — a document message is
  // just another message id from Telegram's point of view.
  return deleteKvMessage(messageId, chatIdOverride, botTokenOverride, botApiBaseUrlOverride)
}
