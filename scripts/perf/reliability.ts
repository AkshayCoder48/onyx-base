/**
 * OnyxBase reliability suite (PRD Phase 9) — correctness under concurrency
 * and edge cases. Run against the local rig.
 *
 * Usage: bun scripts/perf/reliability.ts <appPort> [phase]
 *   phase omitted → full suite (writes a marker file /tmp/rig-cold-keys.json
 *   for the manual cold-restart verification)
 */
export {}

const APP = `http://127.0.0.1:${process.argv[2] || 3100}`
const ONLY = process.argv[3] || ''
const NS = 'rel'
let KEY = ''

let passed = 0
let failed = 0

function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    passed++
    console.log(`  PASS ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failed++
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${APP}${path}`, {
    method,
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  let json: any = null
  try {
    json = await res.json()
  } catch {
    /* ignore */
  }
  return { status: res.status, json }
}

async function waitApp(): Promise<void> {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${APP}/api/health`, { signal: AbortSignal.timeout(2000) })
      if (r.status === 200) return
    } catch {
      /* not up */
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error('app not healthy')
}

async function main() {
  await waitApp()

  // Fresh account for the suite.
  const reg = await fetch(`${APP}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: 'cli', name: 'RelSuite' }),
  })
  const regJson = (await reg.json()) as { apiKey?: string }
  if (!regJson.apiKey) throw new Error('register failed')
  KEY = regJson.apiKey

  const coldKeys: Record<string, unknown> = {}

  // ── 1. Concurrent writes to the SAME key ───────────────────────────────
  if (!ONLY || ONLY === '1') {
    console.log('[1] concurrent writes to the same key (10 workers × 5)')
    const results = await Promise.all(
      Array.from({ length: 10 }, async (_, w) => {
        const r = await call('POST', '/v1/set', { key: 'same:key', value: { w }, collection: NS })
        return { ok: r.status === 200, durable: r.json?.durable === true, w }
      }),
    )
    check('all concurrent same-key writes return 200', results.every((r) => r.ok))
    check('all concurrent same-key writes durable', results.every((r) => r.durable))
    const g = await call('GET', `/v1/get/same:key?collection=${NS}`)
    const finalW = g.json?.value?.w
    check('final value is ONE of the writers', g.status === 200 && typeof finalW === 'number', `final w=${finalW}`)
    coldKeys['same:key'] = { w: finalW }
  }

  // ── 2. Write immediately after delete ─────────────────────────────────
  if (!ONLY || ONLY === '2') {
    console.log('[2] write immediately after delete')
    await call('POST', '/v1/set', { key: 'cycle:key', value: 'first', collection: NS })
    const d = await call('DELETE', `/v1/delete/cycle:key?collection=${NS}`)
    check('delete returns 200', d.status === 200 && d.json?.ok === true)
    const mid = await call('GET', `/v1/get/cycle:key?collection=${NS}`)
    check('deleted key is 404', mid.status === 404)
    const s = await call('POST', '/v1/set', { key: 'cycle:key', value: 'second', collection: NS })
    check('immediate rewrite is 200', s.status === 200)
    const g = await call('GET', `/v1/get/cycle:key?collection=${NS}`)
    check('rewrite visible (no tombstone resurrection)', g.status === 200 && g.json?.value === 'second')
    coldKeys['cycle:key'] = 'second'
  }

  // ── 3. Missing key → clean 404 ────────────────────────────────────────
  if (!ONLY || ONLY === '3') {
    console.log('[3] missing key semantics')
    const g = await call('GET', `/v1/get/never:written?collection=${NS}`)
    check('missing key → 404 (not 500)', g.status === 404, `status=${g.status}`)
  }

  // ── 4. Empty value round-trip ─────────────────────────────────────────
  if (!ONLY || ONLY === '4') {
    console.log('[4] empty value round-trip')
    const s = await call('POST', '/v1/set', { key: 'empty:key', value: '', collection: NS })
    check('empty string set is 200', s.status === 200)
    const g = await call('GET', `/v1/get/empty:key?collection=${NS}`)
    check('empty value reads back', g.status === 200 && g.json?.value === '')
  }

  // ── 5. Large value (> 200KB offload path) ─────────────────────────────
  if (!ONLY || ONLY === '5') {
    console.log('[5] large value offload + read-back')
    const big = { pad: 'y'.repeat(300 * 1024) }
    const s = await call('POST', '/v1/set', { key: 'big:key', value: big, collection: NS })
    check('large set is 200', s.status === 200, `durable=${s.json?.durable}`)
    const g = await call('GET', `/v1/get/big:key?collection=${NS}`)
    check(
      'large value round-trips via ref',
      g.status === 200 && typeof g.json?.value?.pad === 'string' && g.json.value.pad.length === 300 * 1024,
      `len=${g.json?.value?.pad?.length}`,
    )
  }

  // ── 6. Duplicate idempotent requests ──────────────────────────────────
  if (!ONLY || ONLY === '6') {
    console.log('[6] duplicate idempotent sets')
    const a = await call('POST', '/v1/set', { key: 'idem:key', value: 42, collection: NS })
    const b = await call('POST', '/v1/set', { key: 'idem:key', value: 42, collection: NS })
    check('both duplicates 200', a.status === 200 && b.status === 200)
    const g = await call('GET', `/v1/get/idem:key?collection=${NS}`)
    check('value stable', g.status === 200 && g.json?.value === 42)
    coldKeys['idem:key'] = 42
  }

  // ── 7. MGET order + per-key missing semantics ─────────────────────────
  if (!ONLY || ONLY === '7') {
    console.log('[7] mget order + missing semantics')
    await call('POST', '/v1/mset', {
      entries: [
        { key: 'm:1', value: 1, collection: NS },
        { key: 'm:2', value: 2, collection: NS },
        { key: 'm:3', value: 3, collection: NS },
      ],
    })
    const r = await call('POST', '/v1/mget', {
      keys: ['m:2', 'm:missing', 'm:1'],
      collection: NS,
    })
    check('mget is 200', r.status === 200)
    const keys = (r.json?.results ?? []).map((x: any) => x.key)
    check('order preserved', JSON.stringify(keys) === JSON.stringify(['m:2', 'm:missing', 'm:1']), keys.join(','))
    const found = (r.json?.results ?? []).map((x: any) => x.found)
    check('per-key found flags', JSON.stringify(found) === JSON.stringify([true, false, true]), found.join(','))
    check('missing array correct', JSON.stringify(r.json?.missing) === JSON.stringify(['m:missing']))
  }

  // ── 8. Mixed concurrent batch workload ─────────────────────────────────
  if (!ONLY || ONLY === '8') {
    console.log('[8] mixed concurrent mget/mset/get/set/delete')
    const ops: Promise<void>[] = []
    let oks = 0
    let errs = 0
    for (let w = 0; w < 12; w++) {
      ops.push(
        (async () => {
          for (let i = 0; i < 4; i++) {
            try {
              const which = (w + i) % 4
              if (which === 0) {
                const r = await call('POST', '/v1/set', { key: `mix:${w}-${i}`, value: { w, i }, collection: NS })
                if (r.status === 200) oks++
                else errs++
              } else if (which === 1) {
                const r = await call('POST', '/v1/mset', {
                  entries: [
                    { key: `mixm:${w}-${i}`, value: w * 100 + i, collection: NS },
                    { key: `mixm2:${w}-${i}`, value: `s-${w}-${i}`, collection: NS },
                  ],
                })
                if (r.status === 200) oks++
                else errs++
              } else if (which === 2) {
                const r = await call('POST', '/v1/mget', {
                  keys: [`mix:${w}`, `mixm:${w}`],
                  collection: NS,
                })
                if (r.status === 200) oks++
                else errs++
              } else {
                const r = await call('GET', `/v1/get/mix:${w}-${i}?collection=${NS}`)
                if (r.status === 200 || r.status === 404) oks++
                else errs++
              }
            } catch {
              errs++
            }
          }
        })(),
      )
    }
    await Promise.all(ops)
    check('mixed workload: no unexpected failures', errs === 0, `oks=${oks} errs=${errs}`)
    // Final consistency sweep: every mix key written must exist.
    const keys: string[] = []
    for (let w = 0; w < 12; w++) for (let i = 0; i < 4; i++) if ((w + i) % 4 === 0) keys.push(`mix:${w}-${i}`)
    const r = await call('POST', '/v1/mget', { keys, collection: NS })
    check('all mixed-workload writes present', (r.json?.count ?? 0) === keys.length, `count=${r.json?.count}/${keys.length}`)
    for (let w = 0; w < 12; w++) for (let i = 0; i < 4; i++) if ((w + i) % 4 === 1) coldKeys[`mixm:${w}-${i}`] = w * 100 + i
  }

  // Marker for the cold-restart phase.
  if (!ONLY) {
    await Bun.write('/tmp/rig-cold-keys.json', JSON.stringify({ ns: NS, keys: coldKeys, apiKey: KEY }, null, 2))
    console.log(`\n[marker] wrote /tmp/rig-cold-keys.json (${Object.keys(coldKeys).length} keys)`)
    console.log('[next] restart the app, then run: bun scripts/perf/reliability.ts <port> cold')
  }

  console.log(`\nRESULT: ${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}

async function coldPhase() {
  const marker = JSON.parse(await Bun.file('/tmp/rig-cold-keys.json').text()) as {
    ns: string
    keys: Record<string, unknown>
    apiKey: string
  }
  // The TRUE cold-boot flow: authenticate with the ORIGINAL account's key on
  // a fresh instance — authenticate()'s slow path rehydrates the account from
  // the Telegram index, then the record read lazy-loads its segment.
  KEY = marker.apiKey
  const who = await call('GET', '/v1/whoami')
  console.log(`[cold] whoami on fresh instance: status=${who.status}`)
  if (who.status !== 200) throw new Error('auth rehydrate failed on cold instance')

  let ok = 0
  let bad = 0
  for (const [key, expected] of Object.entries(marker.keys)) {
    const g = await call('GET', `/v1/get/${encodeURIComponent(key)}?collection=${marker.ns}`)
    const got = g.json?.value
    const match = g.status === 200 && JSON.stringify(got) === JSON.stringify(expected)
    if (match) ok++
    else {
      bad++
      console.log(`  MISMATCH ${key}: status=${g.status} got=${JSON.stringify(got)?.slice(0, 60)} expected=${JSON.stringify(expected)?.slice(0, 60)}`)
    }
  }
  console.log(`[cold] ${ok}/${ok + bad} keys survived the instance restart`)
  process.exit(bad > 0 ? 1 : 0)
}

if (ONLY === 'cold') {
  coldPhase().catch((e) => {
    console.error(e)
    process.exit(1)
  })
} else {
  main().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}
