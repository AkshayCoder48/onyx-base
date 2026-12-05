/**
 * OnyxBase local perf rig — benchmark runner.
 *
 * Usage: bun scripts/perf/bench-local.ts <appPort> <mockPort> [label] [jsonOut]
 *
 * Assumes BOTH are already running:
 *   - mock-telegram on <mockPort> (bun scripts/perf/mock-telegram.ts <mockPort> 250)
 *   - the Next.js app on <appPort> with env TELEGRAM_BOT_API_URL=http://127.0.0.1:<mockPort>
 *
 * Phases (all measured at the API boundary):
 *   register → first-write (V7 pin bootstrap) → warmup →
 *   single GET (hit) x N → single GET (missing) x N → single SET x N →
 *   MGET x batches → MSET x batches → concurrent GET workers → concurrent SET
 *   workers → read-after-write → delete → final verify.
 *
 * Emits a JSON summary (p50/p95/p99 per phase, error + durability +
 * read-your-writes rates) and fetches mock /__stats before/after for the
 * Telegram call-count delta per phase.
 */
export {}

const APP = `http://127.0.0.1:${process.argv[2] || 3100}`
const MOCK = `http://127.0.0.1:${process.argv[3] || 4010}`
const LABEL = process.argv[4] || 'local'
const OUT = process.argv[5] || ''

const NS = 'bench'

function pct(arr: number[], p: number): number {
  if (!arr.length) return 0
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]
}

function stats(times: number[]) {
  if (!times.length) return { n: 0, avg: 0, p50: 0, p95: 0, p99: 0, max: 0 }
  return {
    n: times.length,
    avg: Math.round(times.reduce((a, b) => a + b, 0) / times.length),
    p50: pct(times, 50),
    p95: pct(times, 95),
    p99: pct(times, 99),
    max: Math.max(...times),
  }
}

async function mockStats(): Promise<Record<string, number>> {
  try {
    const r = await fetch(`${MOCK}/__stats`)
    const j = (await r.json()) as { counts?: Record<string, number> }
    return { ...(j.counts ?? {}) }
  } catch {
    return {}
  }
}

function delta(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const d = (b[k] ?? 0) - (a[k] ?? 0)
    if (d !== 0) out[k] = d
  }
  return out
}

let KEY = ''

async function call(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ ms: number; status: number; ok: boolean; json: any }> {
  const t0 = performance.now()
  const res = await fetch(`${APP}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  let json: any = null
  try {
    json = await res.json()
  } catch {
    /* non-json */
  }
  return { ms: Math.round(performance.now() - t0), status: res.status, ok: res.ok, json }
}

async function waitApp(): Promise<void> {
  for (let i = 0; i < 240; i++) {
    try {
      const r = await fetch(`${APP}/api/health`, { signal: AbortSignal.timeout(2000) })
      if (r.status === 200) return
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error('app did not become healthy in 240s')
}

async function main() {
  const out: Record<string, unknown> = {
    label: LABEL,
    app: APP,
    mock: MOCK,
    rtt: 'simulated 250ms',
    timestamp: new Date().toISOString(),
  }

  await waitApp()

  // ── register a fresh account (CLI source — no email needed) ─────────────
  const reg0 = performance.now()
  const reg = await fetch(`${APP}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: 'cli', name: 'PerfRig' }),
  })
  const regJson = (await reg.json()) as { apiKey?: string }
  if (!regJson.apiKey) throw new Error(`register failed: ${JSON.stringify(regJson).slice(0, 300)}`)
  KEY = regJson.apiKey
  out.registerMs = Math.round(performance.now() - reg0)

  // ── first write: the V7 bootstrap pin (fresh account → migrateToV7) ────
  const s0 = await mockStats()
  const firstSet = await call('POST', '/v1/set', { key: 'boot:key', value: 'boot', collection: NS })
  out.firstSet = { ms: firstSet.ms, status: firstSet.status, durable: firstSet.json?.durable }
  out.firstSetTgCalls = delta(s0, await mockStats())

  // ── warmup (compile + caches + hydrate) ────────────────────────────────
  for (let i = 0; i < 8; i++) {
    await call('POST', '/v1/set', { key: `warm:s${i}`, value: { i }, collection: NS })
  }
  for (let i = 0; i < 8; i++) {
    await call('GET', `/v1/get/warm:s${i}?collection=${NS}`)
  }
  await call('POST', '/v1/mget', { keys: ['warm:s0', 'warm:s1'], collection: NS })
  await call('POST', '/v1/mset', { entries: [{ key: 'warm:m0', value: 1, collection: NS }] })
  await call('DELETE', `/v1/delete/warm:m0?collection=${NS}`)

  // Seed the read corpus: 40 keys. Uses mset when available (AFTER tree),
  // falls back to sequential sets (works on BOTH trees — same methodology).
  {
    const seed = await call('POST', '/v1/mset', {
      entries: Array.from({ length: 40 }, (_, i) => ({ key: `k:${i}`, value: { i, pad: 'x'.repeat(40) }, collection: NS })),
    })
    out.seedViaMset = seed.status === 200
    if (seed.status !== 200) {
      for (let i = 0; i < 40; i++) {
        await call('POST', '/v1/set', { key: `k:${i}`, value: { i, pad: 'x'.repeat(40) }, collection: NS })
      }
    }
  }

  // ── Phase: single GET (hit) ────────────────────────────────────────────
  {
    const times: number[] = []
    const errs: string[] = []
    const c0 = await mockStats()
    for (let i = 0; i < 100; i++) {
      const r = await call('GET', `/v1/get/k:${i % 40}?collection=${NS}`)
      if (r.ok) times.push(r.ms)
      else errs.push(`GET ${r.status}`)
    }
    out.getHit = { ...stats(times), errors: errs.length, tg: delta(c0, await mockStats()) }
  }

  // ── Phase: single GET (missing key) ────────────────────────────────────
  {
    const times: number[] = []
    const c0 = await mockStats()
    for (let i = 0; i < 20; i++) {
      const r = await call('GET', `/v1/get/absent:${i}?collection=${NS}`)
      if (r.status === 404) times.push(r.ms)
    }
    out.getMiss = { ...stats(times), tg: delta(c0, await mockStats()) }
  }

  // ── Phase: single SET ──────────────────────────────────────────────────
  {
    const times: number[] = []
    let durable = 0
    const errs: string[] = []
    const c0 = await mockStats()
    for (let i = 0; i < 30; i++) {
      const r = await call('POST', '/v1/set', { key: `w:${i}`, value: { i, s: 'tiny' }, collection: NS })
      if (r.ok) {
        times.push(r.ms)
        if (r.json?.durable) durable++
      } else errs.push(`SET ${r.status}`)
    }
    out.set = {
      ...stats(times),
      durable,
      durableRate: times.length ? +(durable / times.length).toFixed(3) : 0,
      errors: errs.length,
      tg: delta(c0, await mockStats()),
    }
  }

  // ── Phase: MGET (20 keys/batch) ────────────────────────────────────────
  {
    const times: number[] = []
    let found = 0
    const c0 = await mockStats()
    for (let b = 0; b < 10; b++) {
      const keys = Array.from({ length: 20 }, (_, i) => `k:${(b * 20 + i) % 40}`)
      const r = await call('POST', '/v1/mget', { keys, collection: NS })
      if (r.ok) {
        times.push(r.ms)
        found += r.json?.count ?? 0
      } else if (r.status === 404) {
        out.mget = { unavailable: true }
        break
      }
    }
    if (!out.mget) out.mget = { ...stats(times), found, tg: delta(c0, await mockStats()) }
  }

  // ── Phase: MSET (20 entries/batch) ────────────────────────────────────
  {
    const times: number[] = []
    let durable = 0
    const c0 = await mockStats()
    for (let b = 0; b < 10; b++) {
      const entries = Array.from({ length: 20 }, (_, i) => ({
        key: `mb:${b}-${i}`,
        value: { b, i },
        collection: NS,
      }))
      const r = await call('POST', '/v1/mset', { entries })
      if (r.ok) {
        times.push(r.ms)
        if (r.json?.durable) durable++
      } else if (r.status === 404) {
        out.mset = { unavailable: true }
        break
      }
    }
    if (!out.mset)
      out.mset = {
        ...stats(times),
        durable,
        entriesPerBatch: 20,
        tg: delta(c0, await mockStats()),
      }
  }

  // ── Phase: concurrent GET (20 workers × 5 each) ────────────────────────
  {
    const times: number[] = []
    const errs: number[] = []
    const c0 = await mockStats()
    await Promise.all(
      Array.from({ length: 20 }, async (_, w) => {
        for (let i = 0; i < 5; i++) {
          const r = await call('GET', `/v1/get/k:${(w * 5 + i) % 40}?collection=${NS}`)
          if (r.ok) times.push(r.ms)
          else errs.push(r.status)
        }
      }),
    )
    out.concurrentGet = { ...stats(times), workers: 20, each: 5, errors: errs.length, tg: delta(c0, await mockStats()) }
  }

  // ── Phase: concurrent SET (20 workers × 5 each) ────────────────────────
  {
    const times: number[] = []
    let durable = 0
    const c0 = await mockStats()
    await Promise.all(
      Array.from({ length: 20 }, async (_, w) => {
        for (let i = 0; i < 5; i++) {
          const r = await call('POST', '/v1/set', {
            key: `cw:${w}-${i}`,
            value: { w, i },
            collection: NS,
          })
          if (r.ok) {
            times.push(r.ms)
            if (r.json?.durable) durable++
          }
        }
      }),
    )
    out.concurrentSet = {
      ...stats(times),
      durable,
      durableRate: times.length ? +(durable / times.length).toFixed(3) : 0,
      tg: delta(c0, await mockStats()),
    }
  }

  // ── Phase: read-after-write (read-your-writes on the same instance) ────
  {
    let seen = 0
    const times: number[] = []
    for (let i = 0; i < 15; i++) {
      const w = await call('POST', '/v1/set', { key: `raw:${i}`, value: { i }, collection: NS })
      const g = await call('GET', `/v1/get/raw:${i}?collection=${NS}`)
      if (g.ok && g.json?.value?.i === i) seen++
      if (g.ok) times.push(g.ms)
    }
    out.readAfterWrite = { ...stats(times), seen, rate: +(seen / 15).toFixed(3) }
  }

  // ── Phase: delete ──────────────────────────────────────────────────────
  {
    const times: number[] = []
    for (let i = 0; i < 10; i++) {
      const r = await call('DELETE', `/v1/delete/w:${i}?collection=${NS}`)
      if (r.ok) times.push(r.ms)
    }
    out.delete = stats(times)
  }

  // ── Final durability verification (read back the whole corpus) ─────────
  {
    const r = await call('POST', '/v1/mget', {
      keys: Array.from({ length: 40 }, (_, i) => `k:${i}`),
      collection: NS,
    })
    out.finalVerify = {
      status: r.status,
      found: r.json?.count ?? 0,
      expected: 40,
    }
  }

  const result = JSON.stringify(out, null, 2)
  console.log(result)
  if (OUT) await Bun.write(OUT, result)
}

main().catch((err) => {
  console.error('[bench-local] fatal:', err)
  process.exit(1)
})
