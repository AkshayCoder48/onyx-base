/**
 * OnyxBase — progressive size + record-count scaling benchmark (PRD §12).
 *
 * Phase A (payload sizes): SET/GET/UPDATE/DELETE for 3c, 100c, 1KB, 10KB,
 *   100KB (and optional 1MB stress via arg) — measures p50/p95/max + the
 *   value integrity (byte-exact read-back) + durability flags.
 * Phase B (record counts): N keys written (batched MSET where available to
 *   keep the setup bounded), then random-key GET latency, list latency, and
 *   a spot-delete — measures how READ latency scales with dataset size.
 *
 * Usage: bun scripts/perf/size-bench.ts <port> <apiKey> [label] [stressMB]
 */
export {}

const argBase = process.argv[2] || '3100'
const BASE = argBase.startsWith('http') ? argBase : `http://127.0.0.1:${argBase}`
const KEY = process.argv[3] || ''
const LABEL = process.argv[4] || 'size'
const STRESS = process.argv[5] === '1'
if (!KEY) {
  console.error('api key required')
  process.exit(1)
}
const H = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }

function pct(arr: number[], p: number): number {
  if (!arr.length) return 0
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]
}
function stats(t: number[]) {
  return { n: t.length, p50: pct(t, 50), p95: pct(t, 95), max: Math.max(...(t.length ? t : [0])) }
}

async function req(method: string, path: string, body?: unknown): Promise<{ s: number; ok: boolean; j: any; ms: number }> {
  const t0 = performance.now()
  try {
    const r = await fetch(`${BASE}${path}`, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await r.text()
    let j: any = null
    try { j = JSON.parse(text) } catch { /* */ }
    return { s: r.status, ok: r.ok, j, ms: Math.round(performance.now() - t0) }
  } catch {
    return { s: 0, ok: false, j: null, ms: Math.round(performance.now() - t0) }
  }
}

const sizes: Array<[string, number]> = [
  ['3-char', 3],
  ['100-char', 100],
  ['1KB', 1024],
  ['10KB', 10 * 1024],
  ['100KB', 100 * 1024],
  ...(STRESS ? ([['1MB', 1024 * 1024]] as Array<[string, number]>) : []),
]

function makeValue(bytes: number): string {
  // Deterministic, integrity-checkable payload.
  const chunk = '0123456789abcdefghijklmnopqrstuvwxyz'
  let s = ''
  while (s.length < bytes) s += chunk
  return s.slice(0, bytes)
}

async function main() {
  const out: Record<string, unknown> = { label: LABEL, base: BASE, ts: new Date().toISOString() }
  const col = `sz${Date.now() % 100000}`

  console.log(`=== PHASE A: payload-size progression (${BASE}) ===`)
  for (const [name, size] of sizes) {
    const key = `sz_${size}`
    const value = makeValue(size)
    const setTimes: number[] = []
    const getTimes: number[] = []
    // SET (2 iterations: create + update)
    let r = await req('POST', '/v1/set', { key, collection: col, value })
    setTimes.push(r.ms)
    const durable = r.j?.durable === true
    const r2 = await req('POST', '/v1/set', { key, collection: col, value: value + 'x' }) // update (size+1)
    setTimes.push(r2.ms)
    // GET (x3) + integrity
    let integrityOk = false
    for (let i = 0; i < 3; i++) {
      const g = await req('GET', `/v1/get/${key}?collection=${col}`)
      getTimes.push(g.ms)
      if (g.ok && typeof g.j?.value === 'string' && g.j.value === value + 'x') integrityOk = true
    }
    const del = await req('DELETE', `/v1/delete/${key}?collection=${col}`)
    console.log(
      `  ${name.padEnd(10)} SET ${stats(setTimes).p50}/${stats(setTimes).max}ms durable=${durable}  GET ${stats(getTimes).p50}/${stats(getTimes).p95}ms  DEL ${del.ms}ms  integrity=${integrityOk ? 'EXACT' : 'FAIL'}`,
    )
    out[`size_${size}`] = { set: stats(setTimes), get: stats(getTimes), del: del.ms, durable, integrityOk, delOk: del.ok }
  }

  console.log('\n=== PHASE B: record-count scaling ===')
  for (const n of [100, 1000, 10000]) {
    const tag = `rc${n}_${Date.now() % 100000}`
    const c = `${tag}_col`
    const t0 = performance.now()
    // Seed via MSET batches (the v1 batch endpoint) — bounded parallelism 5.
    const BATCH = 50
    let seeded = 0
    let msetError: string | null = null
    for (let b = 0; b < n / BATCH && !msetError; b++) {
      const entries = Array.from({ length: BATCH }, (_, i) => ({ key: `${tag}_k${b * BATCH + i}`, collection: c, value: `v${b}-${i}` }))
      const r = await req('POST', '/v1/mset', { entries })
      if (!r.ok) { msetError = `batch ${b}: ${r.s} ${JSON.stringify(r.j).slice(0, 80)}`; break }
      seeded += BATCH
    }
    const seedMs = Math.round(performance.now() - t0)
    if (msetError) {
      console.log(`  ${n} keys: SEED FAILED after ${seeded} — ${msetError}`)
      out[`records_${n}`] = { error: mSErrorSafe(msetError), seeded }
      continue
    }
    // Random GETs (50)
    const getTimes: number[] = []
    for (let i = 0; i < 50; i++) {
      const k = `${tag}_k${Math.floor(Math.random() * n)}`
      const g = await req('GET', `/v1/get/${k}?collection=${c}`)
      if (g.ok) getTimes.push(g.ms)
    }
    // LIST (scan)
    const listT0 = performance.now()
    const l = await req('GET', `/v1/list?collection=${c}`)
    const listMs = Math.round(performance.now() - listT0)
    const listed = Array.isArray(l.j?.keys) ? l.j.keys.length : Array.isArray(l.j?.items) ? l.j.items.length : -1
    // spot-delete x5
    const delTimes: number[] = []
    for (let i = 0; i < 5; i++) {
      const k = `${tag}_k${i * 7}`
      const d = await req('DELETE', `/v1/delete/${k}?collection=${c}`)
      delTimes.push(d.ms)
    }
    console.log(
      `  ${String(n).padStart(6)} keys: seed ${seedMs}ms (${(n / (seedMs / 1000)).toFixed(0)}/s)  GET ${stats(getTimes).p50}/${stats(getTimes).p95}ms (n=${getTimes.length})  list ${listMs}ms (${listed})  spot-DEL ${stats(delTimes).p50}ms`,
    )
    out[`records_${n}`] = { seedMs, seedRate: Math.round(n / (seedMs / 1000)), get: stats(getTimes), listMs, listed, spotDel: stats(delTimes) }
    // cleanup (best-effort, deleteCollection range-drop)
    await req('DELETE', `/v1/collections/${c}`)
  }

  await Bun.write(`/tmp/size-bench-${LABEL}.json`, JSON.stringify(out, null, 2))
  console.log(`\n(full json: /tmp/size-bench-${LABEL}.json)`)
}

function mSErrorSafe(m: string): string {
  return m.slice(0, 120)
}

main()
