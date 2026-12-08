/**
 * OnyxBase — V8 Fusion V2 extreme-scale benchmark runner.
 *
 * Usage:
 *   bun scripts/perf/bench-v2.ts [--keys N] [--tables N] [--ops N]
 *       [--label L] [--out DIR]
 *
 * Requires the mock Telegram Bot API running:
 *   bun scripts/perf/mock-telegram.ts <mockPort> <latencyMs>
 * Env (set automatically when run standalone):
 *   TELEGRAM_BOT_API_URL=http://127.0.0.1:<mockPort>
 *
 * Test matrix (mirrors the V8 Fusion V2 spec):
 *   A. BULK LOAD      — N keys into tables via the engine's bulk upsert
 *                       (batches), measuring engine-write vs durability-sync
 *                       time separately + shard upload sizes/counts.
 *   B. 100k GETs      — individual one-by-one point reads, EVERY op timed
 *                       (warm in-memory snapshot) → per-op CSV + percentiles.
 *   C. 100k SETs      — individual one-by-one writes through setKey (the
 *                       durability-gated write path), every op timed.
 *   D. 100k UPDATES   — individual one-by-one updates (read-modify-write).
 *   E. 100k DELETES   — individual one-by-one deletes, every op timed.
 *   G. ISOLATION      — second account created; verify zero cross-account
 *                       visibility (RLS at the engine level).
 *
 * Output: results DIR with summary.json, summary.md, per-op CSVs
 * (tests B–E: index,latencyMs per operation). NO simulated numbers —
 * every figure is measured against the real engine + mock Bot API.
 *
 * Scale guidance (honest limits of a single sandbox process):
 *   - Single table: ~1M keys materialize in RAM (~JS object overhead).
 *   - 10M+: spread across N tables (--tables), each table a V8 collection —
 *     the recommended horizontal pattern. 100M is supported by the harness
 *     but requires deployment-class RAM/disk; the runner will state clearly
 *     what it actually ran.
 */

export {}

// ─── CLI + env setup (BEFORE module imports — engine knobs read env at import) ──

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1]
  return fallback
}

const MOCK_PORT = arg('mockPort', '4010')!
const LATENCY_MS = Number(arg('latency', '0') ?? 0)
const TARGET_KEYS = Number(arg('keys', '100000') ?? 100000) // per-table key count
const TABLE_COUNT = Number(arg('tables', '1') ?? 1)
const INDIV_OPS = Number(arg('ops', '100000') ?? 100000) // tests B–E op count
const LABEL = arg('label', `local-${LATENCY_MS}ms`)!
const OUT_DIR = arg('out', `scripts/perf/results/bench-v2-${LABEL}-${Date.now()}`)!

process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '100000:AAHbench'
process.env.TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '100'
process.env.TELEGRAM_BOT_API_URL = `http://127.0.0.1:${MOCK_PORT}`
process.env.VERCEL = '1' // /tmp data dir — never touches the repo db/
// Engine scale knobs for the benchmark target (documented, real env vars):
//  - shard cap raised so a 1M-key table can split beyond the default 32MB
//  - materialize budget sized for the target dataset
process.env.V8_MAX_SHARDS = String(Math.max(64, Math.ceil((TARGET_KEYS * 48) / (512 * 1024)) + 4))
process.env.V8_MATERIALIZE_BUDGET_BYTES = String(Math.max(48 * 1024 * 1024, TARGET_KEYS * 48 * TABLE_COUNT * 4))

const startTime = Date.now()

const pct = (a: number[], p: number): number => {
  if (!a.length) return 0
  const s = [...a].sort((x, y) => x - y)
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]
}
const statsOf = (times: number[]) => {
  if (!times.length) return { n: 0, opsPerSec: 0, avgMs: 0, p50: 0, p95: 0, p99: 0, maxMs: 0 }
  const total = times.reduce((a, b) => a + b, 0)
  return {
    n: times.length,
    opsPerSec: Math.round(times.length / Math.max(total / 1000, 0.001)),
    avgMs: +(total / times.length).toFixed(3),
    p50: pct(times, 50),
    p95: pct(times, 95),
    p99: pct(times, 99),
    maxMs: Math.max(...times),
  }
}
const rssMb = () => +(process.memoryUsage().rss / 1024 / 1024).toFixed(1)
const heapMb = () => +(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)

async function mockStats(): Promise<Record<string, number>> {
  try {
    const r = await fetch(`http://127.0.0.1:${MOCK_PORT}/__stats`)
    const j = (await r.json()) as { counts?: Record<string, number>; documents?: number }
    return { ...(j.counts ?? {}), _documents: j.documents ?? 0 }
  } catch {
    return {}
  }
}

const report: Record<string, unknown> = {
  label: LABEL,
  mockLatencyMs: LATENCY_MS,
  target: { keysPerTable: TARGET_KEYS, tables: TABLE_COUNT, individualOps: INDIV_OPS },
  env: {
    V8_MAX_SHARDS: process.env.V8_MAX_SHARDS,
    V8_MATERIALIZE_BUDGET_BYTES: process.env.V8_MATERIALIZE_BUDGET_BYTES,
    V8_SHARD_TARGET_BYTES: process.env.V8_SHARD_TARGET_BYTES ?? '524288',
    node: process.version,
  },
  tests: {} as Record<string, unknown>,
}
const csvFiles: Array<{ name: string; rows: string }> = []

function csvOf(times: number[], name: string): void {
  const rows = ['index,latencyMs', ...times.map((t, i) => `${i},${t}`)]
  csvFiles.push({ name, rows: rows.join('\n') })
}

// ─── Run ─────────────────────────────────────────────────────────────────────

async function main() {
  const { mkdirSync, writeFileSync } = await import('node:fs')
  mkdirSync(OUT_DIR, { recursive: true })

  const { createUser, upsertRecordsBulk, flushAccountSync, findRecord, countCollections } = await import('@/lib/data-store')
  const { getKey: kvGetKey, setKey, deleteKey } = await import('@/lib/kv')

  console.log(`\n== V8 Fusion V2 benchmark ==`)
  console.log(`mock: 127.0.0.1:${MOCK_PORT} (latency ${LATENCY_MS}ms)`)
  console.log(`target: ${TARGET_KEYS} keys/table × ${TABLE_COUNT} table(s), ${INDIV_OPS} individual ops\n`)

  const benchUser = await createUser({
    userId: `usr_bench${Date.now().toString(36)}`,
    name: 'Bench V2',
    email: `bench-v2-${Date.now()}@example.com`,
    password: 'benchpassword',
  })
  const user = {
    dbUserId: benchUser.user.id,
    userId: benchUser.user.userId,
    apiKeyId: benchUser.apiKey.id,
    apiKeyName: benchUser.apiKey.name,
    isAdmin: false,
  } as const

  // ── A. Bulk load ──────────────────────────────────────────────────────────
  console.log(`— A. bulk load: ${TARGET_KEYS} keys × ${TABLE_COUNT} table(s)`)
  const batch = 10_000
  const loadEngineTimes: number[] = []
  let loadSyncMs = 0
  const t0 = Date.now()
  let written = 0
  const mockBefore = await mockStats()
  for (let t = 0; t < TABLE_COUNT; t++) {
    const table = `bench_${t}`
    for (let b = 0; b * batch < TARGET_KEYS; b++) {
      const items = Array.from({ length: Math.min(batch, TARGET_KEYS - b * batch) }, (_, i) => {
        const n = b * batch + i
        return {
          collection: table,
          key: `k_${n}`,
          value: JSON.stringify({ n, s: `v-${n}`, tag: n % 7 }),
          valueType: 'json',
        }
      })
      const w0 = Date.now()
      written += upsertRecordsBulk(user.dbUserId, user.userId, items)
      loadEngineTimes.push(Date.now() - w0)
      // Coalesced durability: flush every ~50k keys (the debounced scheduler
      // does the same in production; one pin carries many batches — fewer,
      // bigger flushes mean fewer shard-split re-uploads at scale).
      const flushEvery = Math.max(5, Math.floor((TARGET_KEYS > 500_000 ? 200_000 : 50_000) / batch))
      if (b % flushEvery === flushEvery - 1 || (b + 1) * batch >= TARGET_KEYS) {
        const s0 = Date.now()
        await flushAccountSync(user.userId)
        loadSyncMs += Date.now() - s0
      }
      if ((t * TARGET_KEYS + written) % 200_000 === 0) {
        console.log(`   loaded ${written}/${TARGET_KEYS * TABLE_COUNT} keys (rss ${rssMb()}MB)`)
      }
    }
  }
  const loadTotalMs = Date.now() - t0
  const mockAfterA = await mockStats()
  ;(report.tests as Record<string, unknown>).bulkLoad = {
    keysWritten: written,
    tables: TABLE_COUNT,
    totalMs: loadTotalMs,
    engineWrite: statsOf(loadEngineTimes),
    durabilitySyncMs: loadSyncMs,
    keysPerSec: Math.round((written / Math.max(loadTotalMs / 1000, 0.001)) / 1) || 0,
    mockCallsDelta: mockAfterA,
    rssMb: rssMb(),
    heapMb: heapMb(),
  }
  console.log(`   A done: ${written} keys in ${loadTotalMs}ms (sync ${loadSyncMs}ms), rss ${rssMb()}MB`)

  // ── B. Individual GETs (warm) ────────────────────────────────────────────
  console.log(`— B. ${INDIV_OPS} individual GETs (one by one, warm)`)
  const getTimes: number[] = []
  const getMissing: number[] = []
  const sampleStep = Math.max(1, Math.floor(TARGET_KEYS / Math.max(INDIV_OPS, 1)))
  const tb0 = Date.now()
  for (let i = 0; i < INDIV_OPS; i++) {
    const key = `k_${(i * sampleStep) % TARGET_KEYS}`
    const g0 = Date.now()
    const r = await kvGetKey(user, key, `bench_0`)
    getTimes.push(Date.now() - g0)
    if (!r) getMissing.push(key)
  }
  const getMs = Date.now() - tb0
  csvOf(getTimes, 'b-individual-gets.csv')
  ;(report.tests as Record<string, unknown>).individualGets = {
    ...statsOf(getTimes),
    totalMs: getMs,
    errors: getMissing.length,
    rssMb: rssMb(),
  }
  console.log(`   B done: p50 ${pct(getTimes, 50)}ms p95 ${pct(getTimes, 95)}ms p99 ${pct(getTimes, 99)}ms (${(INDIV_OPS / Math.max(getMs / 1000, 0.001)).toFixed(0)} ops/s)`)

  // ── C. Individual SETs (the durability-gated write path) ──────────────────
  console.log(`— C. ${INDIV_OPS} individual SETs (one by one, gated)`)
  const setTimes: number[] = []
  const tc0 = Date.now()
  let durableCount = 0
  for (let i = 0; i < INDIV_OPS; i++) {
    const key = `w_${i}`
    const s0 = Date.now()
    const res = await setKey(user, { collection: 'bench_writes', key, raw: `val-${i}`, source: 'bench' })
    const ms = Date.now() - s0
    setTimes.push(ms)
    if (res.durable) durableCount++
  }
  const setMs = Date.now() - tc0
  csvOf(setTimes, 'c-individual-sets.csv')
  ;(report.tests as Record<string, unknown>).individualSets = {
    ...statsOf(setTimes),
    totalMs: setMs,
    durableRate: +(100 * durableCount / Math.max(setTimes.length, 1)).toFixed(2),
    rssMb: rssMb(),
  }
  console.log(`   C done: p50 ${pct(setTimes, 50)}ms p95 ${pct(setTimes, 95)}ms durable ${((100 * durableCount / Math.max(setTimes.length, 1)).toFixed(1))}%`)

  // ── D. Individual UPDATEs (read-modify-write) ─────────────────────────────
  console.log(`— D. ${INDIV_OPS} individual UPDATEs (one by one)`)
  const updTimes: number[] = []
  const td0 = Date.now()
  let updErrs = 0
  for (let i = 0; i < INDIV_OPS; i++) {
    const key = `k_${(i * sampleStep) % TARGET_KEYS}`
    const u0 = Date.now()
    const cur = await kvGetKey(user, key, 'bench_0')
    if (!cur) { updErrs++; continue }
    const curVal = (cur.value && typeof cur.value === 'object' ? cur.value : { n: 0 }) as Record<string, unknown>
    await setKey(user, { collection: 'bench_0', key, json: { ...curVal, updated: i }, source: 'bench' })
    updTimes.push(Date.now() - u0)
  }
  const updMs = Date.now() - td0
  csvOf(updTimes, 'd-individual-updates.csv')
  ;(report.tests as Record<string, unknown>).individualUpdates = {
    ...statsOf(updTimes),
    totalMs: updMs,
    errors: updErrs,
  }
  console.log(`   D done: p50 ${pct(updTimes, 50)}ms p95 ${pct(updTimes, 95)}ms errors ${updErrs}`)

  // ── E. Individual DELETEs ──────────────────────────────────────────────────
  console.log(`— E. ${INDIV_OPS} individual DELETEs (one by one)`)
  const delTimes: number[] = []
  const te0 = Date.now()
  let delErrs = 0
  for (let i = 0; i < INDIV_OPS; i++) {
    const key = `k_${(i * sampleStep) % TARGET_KEYS}`
    const d0 = Date.now()
    const res = await deleteKey(user, key, 'bench_0', 'bench')
    if (!res.removed) delErrs++
    delTimes.push(Date.now() - d0)
  }
  const delMs = Date.now() - te0
  csvOf(delTimes, 'e-individual-deletes.csv')
  ;(report.tests as Record<string, unknown>).individualDeletes = {
    ...statsOf(delTimes),
    totalMs: delMs,
    errors: delErrs,
  }
  console.log(`   E done: p50 ${pct(delTimes, 50)}ms p95 ${pct(delTimes, 95)}ms errors ${delErrs}`)

  // ── G. Cross-account isolation (RLS at the engine level) ──────────────────
  console.log(`— G. cross-account isolation`)
  const other = await createUser({
    userId: `usr_other${Date.now().toString(36)}`,
    name: 'Other Account',
    email: `other-${Date.now()}@example.com`,
    password: 'otherpassword',
  })
  const otherUser = { dbUserId: other.user.id, userId: other.user.userId, apiKeyId: other.apiKey.id, apiKeyName: other.apiKey.name, isAdmin: false } as const
  const leakChecks = await Promise.all(
    ['k_0', 'k_1', 'k_2', 'w_0'].map(async (k) => {
      const viaOther = findRecord(otherUser.dbUserId, 'bench_0', k)
      const viaOwner = findRecord(user.dbUserId, 'bench_0', k)
      return { key: k, otherSees: !!viaOther, ownerSees: !!viaOwner }
    }),
  )
  const leaked = leakChecks.filter((c) => c.otherSees).length
  ;(report.tests as Record<string, unknown>).isolation = {
    checks: leakChecks,
    crossAccountLeaks: leaked,
    collectionsForOther: countCollections(otherUser.dbUserId),
  }
  console.log(`   G done: cross-account leaks: ${leaked} (expect 0)`)

  // ── Summary ────────────────────────────────────────────────────────────────
  const mockFinal = await mockStats()
  report.totalMs = Date.now() - startTime
  report.finalState = { rssMb: rssMb(), heapMb: heapMb(), mockCalls: mockFinal }
  report.ran = {
    keysPerTable: TARGET_KEYS,
    tables: TABLE_COUNT,
    individualOpsExecuted: INDIV_OPS,
  }
  report.note =
    'All figures are measured against the real V8 Fusion engine with the mock Bot API as the durable layer. ' +
    `100M-key runs are supported by the harness (--keys 100000000 --tables N) but require deployment-class RAM/disk; ` +
    `this run executed the sizes above.`

  writeFileSync(`${OUT_DIR}/summary.json`, JSON.stringify(report, null, 2))
  for (const f of csvFiles) writeFileSync(`${OUT_DIR}/${f.name}`, f.rows)
  // Markdown summary
  const t = report.tests as Record<string, Record<string, never>>
  const md = [
    `# V8 Fusion V2 benchmark — ${LABEL}`,
    ``,
    `Target: **${TARGET_KEYS} keys/table × ${TABLE_COUNT} tables**, **${INDIV_OPS} individual ops** per timed test. Mock Bot API latency: ${LATENCY_MS}ms.`,
    ``,
    `| Test | n | ops/s | avg ms | p50 | p95 | p99 | max | notes |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- | --- |`,
    ...(['bulkLoad', 'individualGets', 'individualSets', 'individualUpdates', 'individualDeletes'] as const).map((k) => {
      const v = t[k] as Record<string, unknown>
      if (!v) return `| ${k} | — | — | — | — | — | — | — | not run |`
      const engine = v.engineWrite as Record<string, number> | undefined
      return `| ${k} | ${v.n ?? '—'} | ${v.opsPerSec ?? (v.keysPerSec ?? '—')} | ${engine ? engine.avgMs : v.avgMs ?? '—'} | ${engine ? engine.p50 : v.p50 ?? '—'} | ${engine ? engine.p95 : v.p95 ?? '—'} | ${engine ? engine.p99 : v.p99 ?? '—'} | ${engine ? engine.maxMs : v.maxMs ?? '—'} | ${k === 'bulkLoad' ? `${v.keysWritten} keys, sync ${v.durabilitySyncMs}ms` : `${v.totalMs}ms total`} |`
    }),
    ``,
    `Isolation: cross-account leaks = ${(t.isolation as Record<string, unknown>)?.crossAccountLeaks ?? '—'} (must be 0).`,
    ``,
    `CSVs: ${csvFiles.map((f) => f.name).join(', ')} (per-op timings — every operation individually timed).`,
  ].join('\n')
  writeFileSync(`${OUT_DIR}/summary.md`, md)
  console.log(`\nresults → ${OUT_DIR}`)
}

main().catch((err) => {
  console.error('benchmark failed:', err)
  process.exit(1)
})
