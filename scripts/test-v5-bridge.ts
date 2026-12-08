/**
 * OnyxBase — regression test: V5 KV → V8 'Fusion' bridge (retiring the
 * v5-delta Telegram channel).
 *
 * Regression being guarded: `/api/v5/kv` writes used to ride the legacy V5
 * SQLite engine and fire-and-forget `v5-delta-<ts>.json.gz` documents into
 * the Telegram storage chat (caption `ONYXBASE_V5_DELTA|...`). Every write
 * through the v5 REST surface must now ride the V8 Fusion engine — the same
 * engine as the website, the /v1 APIs and the bot.
 *
 * WARM phase (this process):
 *   1. Seeds legacy v5_kv SQLite rows for a synthetic owner.
 *   2. kvSet/kvGet/kvDelete/kvPage/kvCollections through the bridge.
 *   3. Asserts the legacy rows were imported (readable) and the mock chat
 *      received ZERO v5-delta documents (documentsCensus audit).
 *   4. Overwrites one legacy key with a newer value (stale-clobber guard).
 * COLD phase (a child process = a genuinely fresh serverless instance):
 *   5. Re-resolves the bridge account from the pinned index (no local users),
 *      reads the durable values back (import marker respected — the stale
 *      SQLite row must NOT clobber the newer engine value),
 *   6. Writes + deletes through the bridge on the cold instance,
 *   7. Asserts still ZERO v5-delta documents in the chat.
 *
 * Usage: bun scripts/test-v5-bridge.ts            (spawns its own mock)
 *        bun scripts/test-v5-bridge.ts --cold      (child phase — internal)
 * Exit 0 = pass, 1 = fail.
 */
export {}

const IS_COLD = process.argv.includes('--cold')
const MOCK_PORT = 4011
const MOCK_URL = `http://127.0.0.1:${MOCK_PORT}`
const OWNER = 'ownr_v5bridge'
const DB_FILE = process.env.V5B_TEST_DB || `/tmp/v5b-test-${Date.now()}.db`

process.env.TELEGRAM_BOT_TOKEN = '100000:AAHtest'
process.env.TELEGRAM_CHAT_ID = '100'
process.env.TELEGRAM_BOT_API_URL = MOCK_URL
process.env.VERCEL = '1'
process.env.V5_DATABASE_URL = `file:${DB_FILE}`
if (!IS_COLD) console.log(`v5 sqlite: ${DB_FILE}`)

let mockProc: ReturnType<typeof Bun.spawn> | null = null
async function ensureMock(): Promise<void> {
  if (IS_COLD) return // parent keeps the mock alive across the child run
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`${MOCK_URL}/getMe`).then((r) => r.json())
      if ((r as { ok?: boolean }).ok) return
    } catch {
      /* not up yet */
    }
    if (!mockProc) {
      mockProc = Bun.spawn(['bun', 'scripts/perf/mock-telegram.ts', String(MOCK_PORT), '0'], {
        stdout: 'ignore',
        stderr: 'ignore',
      })
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error('mock telegram did not start')
}

async function mockReset(): Promise<void> {
  await fetch(`${MOCK_URL}/__reset`, { method: 'POST' })
}

interface CensusDoc {
  messageId: number
  fileName: string
  caption: string | null
  bytes: number
  deleted: boolean
}

async function mockCensus(): Promise<CensusDoc[]> {
  const r = (await fetch(`${MOCK_URL}/__stats`).then((r) => r.json())) as {
    documentsCensus?: CensusDoc[]
  }
  return r.documentsCensus ?? []
}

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

/** Every uploaded document across the WHOLE run must be v5-delta-free. */
function deltaDocs(census: CensusDoc[]): CensusDoc[] {
  return census.filter(
    (d) => /v5-delta/i.test(d.fileName) || (d.caption ?? '').includes('ONYXBASE_V5_DELTA'),
  )
}

// ─── Cold phase (child process) ──────────────────────────────────────────────
async function coldPhase(): Promise<void> {
  console.log('== cold-instance v5 bridge test (fresh process) ==')
  const { kvGet, kvSet, kvDelete, isOwnerBridged } = await import('@/lib/v5/kv')

  const before = deltaDocs(await mockCensus())
  check('no v5-delta documents before cold ops', before.length === 0)

  // 1. Data continuity: the durable engine value (not the stale SQLite row).
  const legacy1 = await kvGet(OWNER, 'legacy1', 'default')
  check('cold read of bridged key (durable value)', legacy1?.value === 'new1', `got ${JSON.stringify(legacy1?.value)}`)

  const coldkey = await kvGet(OWNER, 'coldkey', 'default')
  check('cold read of warm-written key', coldkey?.value === 'cold-proof', `got ${JSON.stringify(coldkey?.value)}`)

  // 2. Cold-instance writes ride the SAME account.
  const set = await kvSet(OWNER, 'coldmade', { v: 1 }, 'default')
  check('cold kvSet through the bridge', set.key === 'coldmade')
  check('owner is bridged on the cold instance', isOwnerBridged(OWNER))

  const got = await kvGet(OWNER, 'coldmade', 'default')
  check('cold read-your-write', JSON.stringify(got?.value) === '{"v":1}', `got ${JSON.stringify(got?.value)}`)

  const del = await kvDelete(OWNER, 'm1', 'metrics')
  check('cold kvDelete of a live key (tombstone rides V8)', del === true)

  const goneM = await kvGet(OWNER, 'm1', 'metrics')
  check('deleted key reads null', goneM === null)

  // 3. Still zero v5-delta documents.
  await new Promise((r) => setTimeout(r, 700)) // any wrongly-armed legacy fire-and-forget would land here
  const after = deltaDocs(await mockCensus())
  check('STILL zero v5-delta documents after cold ops', after.length === 0, JSON.stringify(after.slice(0, 2)))
}

// ─── Warm phase (parent process) ─────────────────────────────────────────────
async function warmPhase(): Promise<void> {
  console.log('== v5 → v8 bridge test (warm writer) ==')
  await ensureMock()
  await mockReset()

  const { v5db } = await import('@/lib/v5/db')
  const { kvSet, kvGet, kvDelete, kvPage, kvCollections, isOwnerBridged } = await import('@/lib/v5/kv')

  // 1. Seed legacy v5_kv rows (pre-bridge SQLite data).
  const db = await v5db()
  const now = Date.now()
  await db.batch(
    [
      { sql: `INSERT INTO v5_kv (owner, collection, key, value, size, created_at, updated_at, deleted_at) VALUES (?, 'default', 'legacy1', '"old1"', 6, ?, ?, NULL)`, args: [OWNER, now, now] },
      { sql: `INSERT INTO v5_kv (owner, collection, key, value, size, created_at, updated_at, deleted_at) VALUES (?, 'default', 'legacy2', '"old2"', 6, ?, ?, NULL)`, args: [OWNER, now, now] },
      { sql: `INSERT INTO v5_kv (owner, collection, key, value, size, created_at, updated_at, deleted_at) VALUES (?, 'metrics', 'm1', '42', 2, ?, ?, NULL)`, args: [OWNER, now, now] },
    ],
    'write',
  )
  console.log('  seeded legacy v5_kv rows (default: legacy1/legacy2, metrics: m1)')

  const census0 = deltaDocs(await mockCensus())
  check('clean chat at start (no v5-delta)', census0.length === 0)

  // 2. Write through the bridge.
  const set = await kvSet(OWNER, 'coldkey', 'cold-proof', 'default')
  check('kvSet returns the row', set.key === 'coldkey' && set.value === 'cold-proof')
  check('kvSet took the V8 bridge', isOwnerBridged(OWNER))

  // 3. Legacy rows were imported and are readable.
  const legacy1 = await kvGet(OWNER, 'legacy1', 'default')
  check('legacy row imported + readable', legacy1?.value === 'old1', `got ${JSON.stringify(legacy1?.value)}`)

  const m1 = await kvGet(OWNER, 'm1', 'metrics')
  check('legacy row imported (other collection)', m1?.value === 42, `got ${JSON.stringify(m1?.value)}`)

  // 4. Overwrite a legacy key — newer engine value (stale-clobber guard).
  await kvSet(OWNER, 'legacy1', 'new1', 'default')
  const again = await kvGet(OWNER, 'legacy1', 'default')
  check('legacy key overwritten in engine', again?.value === 'new1', `got ${JSON.stringify(again?.value)}`)

  // 5. Delete through the bridge.
  const del = await kvDelete(OWNER, 'legacy2', 'default')
  check('kvDelete removed the imported key', del === true)
  const gone = await kvGet(OWNER, 'legacy2', 'default')
  check('deleted key reads null', gone === null)

  // 6. Page + collections through the bridge.
  const page = await kvPage(OWNER, { collection: 'default', limit: 50 })
  const names = page.items.map((i) => i.key).sort()
  check(
    'kvPage sees engine state (import + writes, no deleted)',
    JSON.stringify(names) === JSON.stringify(['coldkey', 'legacy1']),
    `got ${JSON.stringify(names)}`,
  )
  check('kvPage total matches', page.total === 2, `total=${page.total}`)

  const collections = await kvCollections(OWNER)
  const byName = new Map(collections.map((c) => [c.collection, c.live]))
  check('kvCollections includes default', (byName.get('default') ?? 0) === 2, `default=${byName.get('default')}`)
  check('kvCollections includes metrics', (byName.get('metrics') ?? 0) === 1, `metrics=${byName.get('metrics')}`)

  // 7. THE REGRESSION: no v5-delta document was uploaded for ANY of the ops
  //    above (fire-and-forget legacy channels would land within a beat).
  await new Promise((r) => setTimeout(r, 1200))
  const census = await mockCensus()
  const deltas = deltaDocs(census)
  check(
    'ZERO v5-delta documents uploaded for v5 writes',
    deltas.length === 0,
    deltas.length ? JSON.stringify(deltas.slice(0, 2)) : `${census.length} docs total, none v5-delta`,
  )
  check(
    'durable V8 documents WERE uploaded (shards/core)',
    census.length > 0 && census.some((d) => !d.deleted),
    `${census.length} docs, live=${census.filter((d) => !d.deleted).length}`,
  )

  // 8. Cold-instance phase: a genuinely fresh process (clean module state,
  //    empty main store) re-resolves the bridge from the pinned index.
  console.log('\n== spawning cold-instance child ==')
  const child = Bun.spawn(['bun', 'scripts/test-v5-bridge.ts', '--cold'], {
    stdout: 'inherit',
    stderr: 'inherit',
    env: { ...process.env, V5B_TEST_DB: DB_FILE },
  })
  const code = await child.exited
  check('cold-instance child phase passed', code === 0, `exit=${code}`)

  // 9. Final: still no v5-delta anywhere.
  const finalDeltas = deltaDocs(await mockCensus())
  check('final census: zero v5-delta documents', finalDeltas.length === 0)
}

async function main() {
  if (IS_COLD) {
    await coldPhase()
  } else {
    await warmPhase()
  }
  console.log(`\n== ${passed} passed, ${failed} failed ==`)
  if (mockProc) mockProc.kill()
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('test crashed:', err)
  if (mockProc) mockProc.kill()
  process.exit(1)
})
