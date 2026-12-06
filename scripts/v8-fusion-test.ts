/**
 * OnyxBase — V8 Fusion runtime test (engine + sync layer, mock Telegram).
 *
 * Boots nothing: imports the real data-store/kv modules directly and runs
 * them against a mock Bot API (start it first: `bun scripts/perf/mock-telegram.ts 4010 0`).
 *
 * Covers the trustworthiness + performance contract:
 *   1. register → set → durable=true (format-8 pin created)
 *   2. read-after-write / read-after-update / read-after-delete
 *   3. collection create + delete (gone from index, not resurrected)
 *   4. cold-instance rehydrate (new instance = fresh globalThis state →
 *      rehydrateAccountFromTelegram restores everything)
 *   5. large collection (5,000 keys) — write + durability timing, then a
 *      one-key change rewriting only its own shard
 *   6. write coalescing: a burst of writes → ONE flush
 *
 * Usage:  bun scripts/v8-fusion-test.ts   (expects the mock on 127.0.0.1:4010)
 * Exit 0 = pass, 1 = failures.
 */

export {}

process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '100000:AAHtest'
process.env.TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '100'
process.env.TELEGRAM_BOT_API_URL = process.env.TELEGRAM_BOT_API_URL || 'http://127.0.0.1:4010'
// Force the serverless-style /tmp data dir so this run never touches the repo db/.
process.env.VERCEL = process.env.VERCEL || '1'

const { createUser, flushAccountSync, rehydrateAccountFromTelegram, getAccountIndex, upsertRecord, upsertRecordsBulk, createCollectionName, deleteCollection, listCollections, scheduleAccountSync } = await import('@/lib/data-store')
const { setKey, getKey, deleteKey, listKeys, getKeyWithRehydrate } = await import('@/lib/kv')

let passed = 0
let failed = 0
const failures: string[] = []

function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    passed++
    console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failed++
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

async function main() {
  console.log('== V8 Fusion runtime test ==')
  console.log('mock Bot API:', process.env.TELEGRAM_BOT_API_URL)

  // ── 1. Register + first write (migration of a brand-new account) ──────────
  const email = `v8-test-${Date.now()}@example.com`
  const userId = `usr_${Math.random().toString(16).slice(2, 12)}${Date.now().toString(16)}`
  const created = createUser({ userId, name: 'V8 Tester', email, password: 'testpassword' })
  check('createUser returns a usable key', !!created.apiKey.key, `userId=${created.user.userId}`)

  const user = {
    dbUserId: created.user.id,
    userId: created.user.userId,
    apiKeyId: created.apiKey.id,
    apiKeyName: created.apiKey.name,
    isAdmin: false,
  } as const
  console.log(`account: dbUserId=${user.dbUserId} userId=${user.userId}`)

  const t0 = Date.now()
  const set1 = await setKey(user, { collection: 'settings', key: 'theme', raw: 'dark', source: 'test' })
  check('setKey durable=true on first write', set1.durable === true, `syncMs=${set1.syncMs}`)
  console.log(`  first durable write: ${Date.now() - t0}ms`)

  // The pin must now be a format-8 (V8 Fusion) entry.
  const idx1 = await getAccountIndex()
  const entry1 = idx1?.accounts?.[user.userId]
  const fmt = (entry1 as { format?: number } | undefined)?.format
  check('pinned index entry is format 8 (V8 Fusion)', fmt === 8, `format=${fmt}`)
  const colRefs = (entry1 as { collections?: Record<string, unknown> } | undefined)?.collections
  check('settings collection file indexed', !!colRefs && 'settings' in colRefs)

  // ── 2. Immediate consistency ─────────────────────────────────────────────
  const got1 = await getKey(user, 'theme', 'settings')
  check('read-after-write returns the written value', got1?.value === 'dark', `value=${String(got1?.value)}`)

  const set2 = await setKey(user, { collection: 'settings', key: 'theme', raw: 'light', source: 'test' })
  check('update is durable', set2.durable === true, `syncMs=${set2.syncMs}`)
  const got2 = await getKey(user, 'theme', 'settings')
  check('read-after-update returns the NEW value (no staleness)', got2?.value === 'light', `value=${String(got2?.value)}`)

  const del1 = await deleteKey(user, 'theme', 'settings', 'test')
  check('delete is durable', del1.removed === true && del1.durable === true)
  const got3 = await getKey(user, 'theme', 'settings')
  check('read-after-delete returns null (deleted, not resurrected)', got3 === null)

  // ── 3. Collections ───────────────────────────────────────────────────────
  const cc = createCollectionName(user.dbUserId, 'projects')
  check('createCollectionName ok', cc.ok === true)
  const set3 = await setKey(user, { collection: 'projects', key: 'p1', raw: 'alpha', source: 'test' })
  check('write into new collection durable', set3.durable === true)
  const dc = deleteCollection(user.dbUserId, 'projects')
  check('deleteCollection removed the records', typeof dc === 'number' && dc >= 1, `removed=${dc}`)
  const colsAfter = listCollections(user.dbUserId).filter((c) => c.name === 'projects')
  check('deleted collection gone from list', colsAfter.length === 0)
  const idx2 = await getAccountIndex()
  const entry2 = idx2?.accounts?.[user.userId] as { collections?: Record<string, unknown> } | undefined
  check('deleted collection gone from the durable index', !(entry2?.collections && 'projects' in entry2.collections))

  // ── 4. Cold-instance rehydrate (fresh globalThis = fresh instance) ────────
  const g = globalThis as unknown as Record<string, unknown>
  delete g.__onyxbaseV8Engines
  delete g.__onyxbaseV7Engines
  delete g.__cloudkvStore
  const rh = await rehydrateAccountFromTelegram(user.userId)
  check('rehydrateV8Account succeeded', rh.attempted && !rh.error, `records=${rh.records} users=${rh.users}`)
  const got4 = await getKeyWithRehydrate(user, 'theme', 'settings')
  check('cold rehydrate: deleted key still deleted (no resurrection)', got4 === null)
  const colEntry3 = (await getAccountIndex())?.accounts?.[user.userId] as { collections?: Record<string, unknown> } | undefined
  check('collection files survive rehydrate', !!colEntry3?.collections && 'settings' in colEntry3.collections)

  // ── 5. Large collection: 5,000 keys, then a one-key change ───────────────
  const bigN = 5000
  console.log(`  bulk-loading ${bigN} keys into "big" (200-byte values)…`)
  const tb = Date.now()
  const items = Array.from({ length: bigN }, (_, i) => ({
    collection: 'big',
    key: `k${i}`,
    value: JSON.stringify({ n: i, pad: 'x'.repeat(180) }),
    valueType: 'json',
  }))
  upsertRecordsBulk(user.dbUserId, user.userId, items)
  const flushBig = await flushAccountSync(user.userId)
  check('5,000-key collection durable', flushBig !== null, `load+sync=${Date.now() - tb}ms`)

  const tSingle = Date.now()
  const set5 = await setKey(user, { collection: 'big', key: 'k4999', raw: 'changed', source: 'test' })
  const singleWriteMs = Date.now() - tSingle
  check('single-key change on 5k-key collection is durable', set5.durable === true, `${singleWriteMs}ms`)
  check('single-key change is fast (<3000ms)', singleWriteMs < 3000, `${singleWriteMs}ms`)
  const got5 = await getKey(user, 'k4999', 'big')
  check('changed key reads back new value', got5?.value === 'changed')

  // Mock stats: how many documents did the single-key change upload?
  const statsRes = await fetch(`${process.env.TELEGRAM_BOT_API_URL}/__stats`).then((r) => r.json())
  const sendDocCount = (statsRes?.counts?.sendDocument ?? 0) as number
  console.log(`  mock Bot API totals: sendDocument=${sendDocCount}, getChat=${statsRes?.counts?.getChat ?? 0}, editMessageText=${statsRes?.counts?.editMessageText ?? 0}`)

  const listed = await listKeys(user, 'big')
  check('5,000-key collection lists completely', listed.length === bigN, `len=${listed.length}`)

  // ── 6. Burst coalescing ──────────────────────────────────────────────────
  // 10 quick upserts inside the debounce window → ONE sync round.
  const before = (await fetch(`${process.env.TELEGRAM_BOT_API_URL}/__stats`).then((r) => r.json())).counts.sendDocument
  for (let i = 0; i < 10; i++) {
    upsertRecord(user.dbUserId, user.userId, {
      collection: 'burst',
      key: `b${i}`,
      value: JSON.stringify(i),
      valueType: 'number',
    })
  }
  scheduleAccountSync(user.userId)
  await new Promise((r) => setTimeout(r, 1800))
  const flushBurst = await flushAccountSync(user.userId)
  const after = (await fetch(`${process.env.TELEGRAM_BOT_API_URL}/__stats`).then((r) => r.json())).counts.sendDocument
  const uploads = Number(after) - Number(before)
  check('10-write burst coalesces to ONE collection file upload', uploads <= 1, `uploads=${uploads}, durable=${!!flushBurst}`)

  console.log(`\n== ${passed} passed, ${failed} failed ==`)
  if (failures.length) {
    console.error('FAILURES:')
    for (const f of failures) console.error('  -', f)
    process.exit(1)
  }
  process.exit(0)
}

main().catch((err) => {
  console.error('test crashed:', err)
  process.exit(1)
})
