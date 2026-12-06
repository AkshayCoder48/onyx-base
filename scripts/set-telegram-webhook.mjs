#!/usr/bin/env node
/**
 * Register the OnyxBase V8 Fusion Telegram webhook.
 *
 * Usage:
 *   node scripts/set-telegram-webhook.mjs
 *
 * Env:
 *   TELEGRAM_BOT_TOKEN      — the storage bot token (required)
 *   PUBLIC_BASE_URL         — your deployment origin, e.g. https://onyxbase-chi.vercel.app
 *                             (fallback: NEXT_PUBLIC_APP_URL)
 *   TELEGRAM_WEBHOOK_SECRET — optional shared secret; when set, Telegram signs
 *                             every update request with it and /api/v8/telegram
 *                             rejects unsigned traffic (recommended). A random
 *                             one is generated here when omitted.
 *
 * After this, the bot answers /set /get /del /list /stats commands in ANY
 * private chat with the bot, running on the same V8 Fusion engine as the
 * website (bind each chat with /auth <API key>).
 */

import { randomBytes } from 'node:crypto'

const token = process.env.TELEGRAM_BOT_TOKEN
if (!token) {
  console.error('TELEGRAM_BOT_TOKEN is required (the same bot used for storage).')
  process.exit(1)
}
const base = (process.env.PUBLIC_BASE_URL || process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '')
if (!base) {
  console.error('PUBLIC_BASE_URL (or NEXT_PUBLIC_APP_URL) is required, e.g. https://onyxbase-chi.vercel.app')
  process.exit(1)
}
const secret = process.env.TELEGRAM_WEBHOOK_SECRET || `onyx-${randomBytes(16).toString('hex')}`
const url = `${base}/api/v8/telegram`

const res = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    url,
    secret_token: secret,
    allowed_updates: ['message'],
    drop_pending_updates: true,
  }),
})
const data = await res.json()
if (data.ok) {
  console.log('Webhook registered:')
  console.log(`  url:    ${url}`)
  console.log(`  secret: ${secret}`)
  if (!process.env.TELEGRAM_WEBHOOK_SECRET) {
    console.log('\nIMPORTANT: set this same value as the TELEGRAM_WEBHOOK_SECRET env var')
    console.log('on your deployment so unsigned traffic is rejected:')
    console.log(`  TELEGRAM_WEBHOOK_SECRET=${secret}`)
  }
} else {
  console.error('setWebhook failed:', data.description)
  process.exit(1)
}
