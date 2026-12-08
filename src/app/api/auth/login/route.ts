import { NextRequest } from 'next/server'
import { ok, fail, authenticate } from '@/lib/auth'
import {
  findUserByCredentialsWithRehydrate,
  findUserByEmail,
  listApiKeys,
  rehydrateUserFromTelegram,
  countRecords,
  countCollections,
  countLogs,
} from '@/lib/data-store'
import { logAction } from '@/lib/kv'
import { sendEventMessage } from '@/lib/telegram'
import { resolveChatId, resolveBotToken } from '@/lib/data-store'

export const runtime = 'nodejs'

// ─── Simple in-memory rate limiter (per-IP) ──────────────────────────────────
// Password login is a recovery flow that returns a live API key, so we throttle
// it to resist brute-force. 10 attempts / minute / IP is plenty for a human who
// typed their password wrong a few times, but slows credential stuffing.
const HITS = new Map<string, { count: number; windowStart: number }>()
const WINDOW_MS = 60_000
const MAX_HITS = 10

function rateLimited(ip: string): boolean {
  const now = Date.now()
  const entry = HITS.get(ip)
  if (!entry || now - entry.windowStart > WINDOW_MS) {
    HITS.set(ip, { count: 1, windowStart: now })
    return false
  }
  entry.count++
  return entry.count > MAX_HITS
}

/**
 * POST /api/auth/login
 * Body: { "email": "me@example.com", "password": "secret" }
 *    or: { "apiKey": "kv_live_…" | "onyxbase_…" }
 *
 * Two sign-in modes:
 *   1. API key — direct authentication with a kv_live_* key (or an
 *      onyxbase_* admin key). The key IS the credential, so this never
 *      needs a recovery round trip; it is also the admin recovery path
 *      (set BOOTSTRAP_ADMIN_KEY in the deployment env, then sign in here).
 *   2. Email + password recovery login for users who lost their key.
 *
 * Security:
 *   - Rate-limited per IP (10/min) for the password path; the API-key path
 *     authenticates the same way every other Bearer request does.
 *   - Password mode returns the same generic error for "no such email" and
 *     "wrong password" so an attacker can't enumerate registered emails.
 */
export async function POST(req: NextRequest) {
  const ip =
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    req.headers.get('x-real-ip') ||
    'unknown'
  if (rateLimited(ip)) {
    return fail('Too many login attempts. Please wait a minute and try again.', 429)
  }

  let email: string | undefined
  let password: string | undefined
  let apiKeyInput: string | undefined
  try {
    const body = await req.json()
    email = typeof body.email === 'string' ? body.email.trim() : undefined
    password = typeof body.password === 'string' ? body.password : undefined
    apiKeyInput = typeof body.apiKey === 'string' ? body.apiKey.trim() : undefined
  } catch {
    /* fall through */
  }

  // ── API-key sign-in (instant — no recovery round trip) ──────────────────
  if (apiKeyInput && !email) {
    try {
      const authed = await authenticate(`Bearer ${apiKeyInput}`)
      if (!authed) throw new Error('key rejected')
      const keys = listApiKeys(authed.dbUserId).filter((k) => !k.revoked)
      await logAction(
        authed,
        'login',
        undefined,
        'dashboard session started via API key',
        'dashboard',
      )
      const isAdmin = apiKeyInput.startsWith('onyxbase_')
      return ok({
        userId: authed.userId,
        apiKey: apiKeyInput,
        apiKeyName: (keys[0] ?? { name: isAdmin ? 'Admin key' : 'API key' }).name,
        name: isAdmin ? 'Administrator' : (keys[0]?.name ?? 'Developer'),
        email: null,
        plan: isAdmin ? 'admin' : 'unlimited',
        createdAt: new Date().toISOString(),
        counts: {
          records: countRecords(authed.dbUserId),
          collections: countCollections(authed.dbUserId),
          apiKeys: isAdmin ? 0 : keys.length,
          logs: countLogs(authed.dbUserId),
        },
        isAdmin,
        message: 'Signed in with an API key.',
      })
    } catch (err) {
      console.error('[auth/login] apiKey sign-in failed:', err)
      return fail('Invalid API key.', 401)
    }
  }

  if (!email) {
    return fail('Email is required.', 400)
  }

  // ── Password-login path ────────────────────────────────────────────────────
  if (!password) {
    return fail('Password is required.', 400)
  }

  const user = await findUserByCredentialsWithRehydrate(email, password)
  if (!user) {
    // Deliberately generic — don't reveal whether the email exists.
    return fail('Incorrect email or password.', 401)
  }

  // Best-effort: rehydrate this user's keys from their own Telegram chat (if
  // they configured one). This is what makes a lost key recoverable even when
  // the local store was wiped — the manifest lives in THEIR chat.
  try {
    await rehydrateUserFromTelegram(user.id)
  } catch (err) {
    console.error('[auth/login] rehydrate failed:', err)
  }

  // Pick the most recent non-revoked key to hand back. If ALL keys were
  // revoked (rare), tell the user — we don't auto-mint here to avoid
  // surprising key proliferation.
  const keys = listApiKeys(user.id).filter((k) => !k.revoked)
  const apiKey = keys[0]
  if (!apiKey) {
    return fail(
      'Your account has no active API keys (all were revoked). Sign in with an existing key or contact support.',
      403,
    )
  }

  const authed = {
    dbUserId: user.id,
    userId: user.userId,
    apiKeyId: apiKey.id,
    apiKeyName: apiKey.name,
  } as const

  await logAction(
    authed as never,
    'login',
    undefined,
    'dashboard session started via email+password recovery',
    'dashboard',
  )

  // Mirror the login event to the Telegram backup channel (the user's own
  // chat if configured, else the env default).
  void sendEventMessage(
    {
      owner: user.userId,
      event: 'login',
      detail: `email+password recovery · key=${apiKey.name}`,
      source: 'dashboard',
      ts: Math.floor(Date.now() / 1000),
    },
    resolveChatId(user.id),
    resolveBotToken(user.id),
  )

  return ok({
    userId: user.userId,
    apiKey: apiKey.key,
    apiKeyName: apiKey.name,
    name: user.name,
    email: user.email,
    plan: user.plan,
    createdAt: user.createdAt,
    isAdmin: false,
    counts: {
      records: countRecords(user.id),
      collections: countCollections(user.id),
      apiKeys: keys.length,
      logs: countLogs(user.id),
    },
    message: 'Signed in via email + password. Your API key has been retrieved.',
  })
}
