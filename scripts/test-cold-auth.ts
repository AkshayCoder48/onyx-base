/**
 * OnyxBase — regression test: COLD-INSTANCE AUTH (the "401 after re-login" fix).
 *
 * Regression being guarded: the V8 Fusion port obtained the engine BEFORE
 * restoring the account core, so on any fresh serverless instance
 * rehydrateV8Account() was a silent no-op (attempted:false) — authenticate()
 * rehydrated NOTHING and email+password login failed with "Incorrect email or
 * password" even though the credentials were correct (and API-key requests
 * returned 401 after re-login). The fix restores the core manifest FIRST
 * (identity before engine). This test proves a COLD store (no users, no keys,
 * no engines) can: (1) rehydrate identity from the account index + core doc,
 * (2) authenticate by API key, (3) authenticate by email+password.
 *
 * Requires the mock Bot API on 127.0.0.1:4010 (latency 0):
 *   bun scripts/perf/mock-telegram.ts 4010 0
 * Run:  bun scripts/test-cold-auth.ts   → exit 0 = pass, 1 = fail.
 */
export {}

process.env.TELEGRAM_BOT_TOKEN = '100000:AAHtest'
process.env.TELEGRAM_CHAT_ID = '100'
process.env.TELEGRAM_BOT_API_URL = 'http://127.0.0.1:4010'
process.env.VERCEL = '1'

const ds = await import('@/lib/data-store')
const { authenticate } = await import('@/lib/auth')
const { findUserByCredentialsWithRehydrate } = await import('@/lib/data-store')
const { setKey } = await import('@/lib/kv')

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    passed++
    console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failed++
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

async function main() {
  console.log('== cold-instance auth regression test ==')
  // 1. Write a key durably (this instance plays the WARM writer).
  const email = `coldauth-${Date.now()}@example.com`
  const created = ds.createUser({ userId: `usr_cold${Date.now().toString(36)}`, name: 'Cold Auth', email, password: 'coldpassword' })
  const user = { dbUserId: created.user.id, userId: created.user.userId, apiKeyId: created.apiKey.id, apiKeyName: created.apiKey.name, isAdmin: false }
  const apiKey = created.apiKey.key
  const res = await setKey(user, { collection: 'default', key: 'cold', raw: 'auth', source: 'test' })
  check('warm writer made the key durable', res.durable === true)

  // 2. Simulate the COLD instance: the store lives on globalThis
  //    (__cloudkvStore — the serverless-survival cache), so blanking its
  //    arrays here is EXACTLY what a fresh serverless instance starts with.
  const g = globalThis as unknown as { __cloudkvStore?: { users: unknown[]; apiKeys: unknown[]; records: unknown[] } }
  const store = g.__cloudkvStore
  if (!store) throw new Error('store not on globalThis — cannot simulate cold instance')
  store.users.length = 0
  store.apiKeys.length = 0
  store.records.length = 0

  // 3. THE REGRESSION: API-key auth on a cold store rehydrates identity.
  const authed = await authenticate(`Bearer ${apiKey}`)
  check('COLD API-key auth succeeds (rehydrate-on-miss)', authed?.userId === created.user.userId, `authed=${authed?.userId}`)

  // 4. Cold email+password auth (the login route's lookup).
  const byCreds = await findUserByCredentialsWithRehydrate(email, 'coldpassword')
  check('COLD email+password login succeeds', byCreds?.userId === created.user.userId)

  // 5. Negative: wrong password still fails (no auth bypass).
  const wrong = await findUserByCredentialsWithRehydrate(email, 'wrong-password')
  check('wrong password still rejected', wrong === null)

  console.log(`\n== ${passed} passed, ${failed} failed ==`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('test crashed:', err)
  process.exit(1)
})
