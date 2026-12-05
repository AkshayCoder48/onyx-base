/**
 * OnyxBase — automated CRUD + correctness suite (PRD §11).
 *
 * Exercises EVERY fundamental operation through BOTH integration surfaces:
 *   - direct v1 API     (/v1/set /v1/get /v1/delete /v1/list /v1/collections)
 *   - dashboard API     (/api/dashboard/records|collections)
 * and optionally across a two-instance "spray" (baseB set) simulating Vercel
 * instance routing, with cold-instance verification.
 *
 * Data-correctness checks: read-after-write, read-after-update,
 * read-after-delete, duplicate collection/key, missing key 404, missing
 * collection, unauthorized 401, concurrent writes, concurrent deletes,
 * concurrent read-your-writes.
 *
 * Usage:
 *   bun scripts/perf/crud-suite.ts <baseA|portA> <apiKey> [baseB|portB] [label]
 *   (bases may be full URLs — e.g. https://onyxbase-chi.vercel.app — or ports)
 * Exit code 0 = all checks passed; 1 = failures.
 */
export {}

const argA = process.argv[2] || '3100'
const A = argA.startsWith('http') ? argA : `http://127.0.0.1:${argA}`
const KEY = process.argv[3] || ""
const argB = process.argv[4] || ""
const B = argB ? (argB.startsWith('http') ? argB : `http://127.0.0.1:${argB}`) : null
const LABEL = process.argv[5] || 'crud'

if (!KEY) {
  console.error('api key required')
  process.exit(1)
}
const H = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }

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
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

async function req(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; ok: boolean; json: any; ms: number; text: string }> {
  const t0 = performance.now()
  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: H,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let json: any = null
    try {
      json = JSON.parse(text)
    } catch {
      /* non-json */
    }
    return { status: res.status, ok: res.ok, json, ms: Math.round(performance.now() - t0), text: text.slice(0, 200) }
  } catch (e) {
    return { status: 0, ok: false, json: null, ms: Math.round(performance.now() - t0), text: String(e) }
  }
}

const pick = (arr: number[]) => {
  const s = [...arr].sort((a, b) => a - b)
  return { p50: s[Math.floor(s.length / 2)] ?? 0, max: s[s.length - 1] ?? 0 }
}

async function main() {
  const tag = `cs${Date.now() % 100000}`
  const col = `${tag}_col`

  console.log(`\n=== CRUD SUITE [${LABEL}] A=${A}${B ? ` B=${B}` : ''} ===\n`)

  /** Retry a GET until it satisfies pred (or timeout). Cross-instance reads
   * converge within ~2s (documented eventual-consistency window: the warm
   * hit path serves local memory + a detached tip freshen). */
  const eventually = async (
    base: string,
    path: string,
    pred: (r: Awaited<ReturnType<typeof req>>) => boolean,
    timeoutMs = 4000,
    label = '',
  ): Promise<{ ok: boolean; ms: number; r: Awaited<ReturnType<typeof req>> }> => {
    const t0 = performance.now()
    for (;;) {
      const r = await req(base, 'GET', path)
      if (pred(r)) return { ok: true, ms: Math.round(performance.now() - t0), r }
      if (performance.now() - t0 > timeoutMs) return { ok: false, ms: Math.round(performance.now() - t0), r }
      await new Promise((res) => setTimeout(res, 400))
    }
  }

  console.log('— CREATE resource (v1 + dashboard) —')
  let r = await req(A, 'POST', '/v1/collections', { name: col })
  check('CREATE collection via v1', r.ok && r.json?.ok === true, `${r.ms}ms durable=${r.json?.durable}`)
  r = await req(A, 'POST', '/v1/collections', { name: col })
  check('DUPLICATE collection create → 200 + existed:true', r.ok && r.json?.existed === true, `${r.ms}ms`)
  r = await req(A, 'GET', '/v1/collections')
  check('LIST collections includes new collection', r.ok && (r.json?.collections ?? []).some((c: any) => c.name === col), `${r.ms}ms`)

  console.log('\n— SET / GET / UPDATE / DELETE (v1, 3-char value) —')
  const setTimes: number[] = []
  r = await req(A, 'POST', '/v1/set', { key: 'k1', collection: col, value: 'abc' })
  setTimes.push(r.ms)
  check('SET 3-char value', r.ok && r.json?.value === 'abc' && r.json?.durable === true, `${r.ms}ms durable=${r.json?.durable} syncMs=${r.json?.syncMs ?? 'n/a'}`)
  r = await req(B ?? A, 'GET', `/v1/get/k1?collection=${col}`)
  check(`GET 3-char value (${B ? 'cross-instance' : 'same-instance'})`, r.ok && r.json?.value === 'abc', `${r.ms}ms`)
  check('GET returns correct type', r.json?.type === 'string')
  r = await req(A, 'POST', '/v1/set', { key: 'k1', collection: col, value: 'def' })
  setTimes.push(r.ms)
  check('UPDATE (upsert) value', r.ok && r.json?.value === 'def' && r.json?.durable === true, `${r.ms}ms`)
  const up = await eventually(B ?? A, `/v1/get/k1?collection=${col}`, (x) => x.ok && x.json?.value === 'def')
  check('READ-AFTER-UPDATE sees new value (≤2s convergence)', up.ok, up.ok ? `${up.ms}ms` : `stale after 4s: ${up.r.text.slice(0, 80)}`)
  r = await req(A, 'DELETE', `/v1/delete/k1?collection=${col}`)
  check('DELETE key', r.ok && r.json?.deleted === true && r.json?.durable === true, `${r.ms}ms`)
  const del = await eventually(B ?? A, `/v1/get/k1?collection=${col}`, (x) => x.status === 404)
  check('READ-AFTER-DELETE → 404 (≤2s convergence)', del.ok, del.ok ? `${del.ms}ms` : `still present after 4s: ${del.r.text.slice(0, 80)}`)

  console.log('\n— LIST —')
  await req(A, 'POST', '/v1/set', { key: 'L1', collection: col, value: 'v1' })
  await req(A, 'POST', '/v1/set', { key: 'L2', collection: col, value: 'v2' })
  r = await req(A, 'GET', `/v1/list?collection=${col}`)
  const listed = r.json?.keys ?? r.json?.items ?? []
  check('LIST keys in collection', r.ok && listed.length >= 2, `${r.ms}ms ${listed.length} keys`)

  console.log('\n— Dashboard surface —')
  r = await req(A, 'POST', '/api/dashboard/records', { key: 'dkey', collection: col, value: 'dash' })
  check('CREATE key via dashboard API', r.ok && r.json?.record?.value === 'dash' && r.json?.record?.durable === true, `${r.ms}ms`)
  r = await req(B ?? A, 'GET', `/api/dashboard/records?collection=${col}`)
  const recs = r.json?.records ?? []
  check('LIST keys via dashboard API (cross-instance read-your-writes)', r.ok && recs.some((x: any) => x.key === 'dkey'), `${r.ms}ms`)
  r = await req(B ?? A, 'GET', `/api/dashboard/collections`)
  check('LIST collections via dashboard API', r.ok && (r.json?.collections ?? []).some((c: any) => c.name === col), `${r.ms}ms`)
  r = await req(A, 'DELETE', `/api/dashboard/records/dkey?collection=${col}`)
  check('DELETE key via dashboard API', r.ok && r.json?.deleted === true, `${r.ms}ms`)

  console.log('\n— Error semantics —')
  r = await req(A, 'GET', `/v1/get/definitely_missing_${tag}?collection=${col}`)
  check('GET missing key → 404', r.status === 404, `${r.status} in ${r.ms}ms`)
  r = await req(A, 'POST', '/v1/set', { key: 'x', collection: `nope_${tag}`, value: 'v' })
  check('SET into missing collection auto-creates (documented semantics)', r.ok, `${r.status} in ${r.ms}ms`)
  r = await req(A, 'DELETE', `/v1/collections/nope_missing_${tag}`)
  check('DELETE missing collection → 404', r.status === 404, `${r.status}`)
  r = await req(A, 'POST', '/v1/set', { value: 'no-key' })
  check('SET without key → 400', r.status === 400, `${r.status}`)
  const noAuth = await fetch(`${A}/v1/get/x`) // raw fetch: NO Authorization header
  check('unauthorized without key → 401', noAuth.status === 401, `${noAuth.status}`)
  const badR = await fetch(`${A}/v1/get/x`, { headers: { Authorization: 'Bearer kv_live_invalid_key_000' } })
  check('invalid key → 401', badR.status === 401, `${badR.status}`)

  console.log('\n— Concurrency (10 parallel SETs + 10 parallel DELETEs, ' + (B ? 'across 2 instances' : 'single instance') + ') —')
  const bases = B ? [A, B] : [A]
  const concKeys = Array.from({ length: 10 }, (_, i) => `${tag}_c${i}`)
  const writes = await Promise.all(
    concKeys.map((k, i) => req(bases[i % bases.length], 'POST', '/v1/set', { key: k, collection: col, value: `v${i}` })),
  )
  check('CONCURRENT writes all ok', writes.every((w) => w.ok), `${writes.filter((w) => w.ok).length}/10`)
  check('CONCURRENT writes all durable', writes.every((w) => w.json?.durable === true), `${writes.filter((w) => w.json?.durable).length}/10`)
  await new Promise((res) => setTimeout(res, 2000))
  const gets = await Promise.all(concKeys.map((k, i) => req(bases[i % bases.length], 'GET', `/v1/get/${k}?collection=${col}`)))
  check('CONCURRENT read-your-writes', gets.every((g) => g.ok), `${gets.filter((g) => g.ok).length}/10`)
  const dels = await Promise.all(concKeys.map((k, i) => req(bases[i % bases.length], 'DELETE', `/v1/delete/${k}?collection=${col}`)))
  const delOk = dels.filter((d) => d.ok).length
  check('CONCURRENT deletes all succeed (no spurious 404)', delOk === 10, `${delOk}/10 — ${dels.filter((d) => !d.ok).map((d) => d.status).join(',') || 'clean'}`)
  const gone = await Promise.all(
    concKeys.map((k) => eventually(A, `/v1/get/${k}?collection=${col}`, (g) => g.status === 404)),
  )
  check('deleted keys all gone (≤2s convergence)', gone.every((g) => g.ok), `${gone.filter((g) => g.ok).length}/10`)

  console.log('\n— DELETE collection —')
  r = await req(A, 'DELETE', `/v1/collections/${col}`)
  check('DELETE collection', r.ok && r.json?.deleted === true, `${r.ms}ms removed=${r.json?.removed} durable=${r.json?.durable}`)
  const collGone = await eventually(B ?? A, `/v1/get/L1?collection=${col}`, (x) => x.status === 404)
  check('collection records gone after delete (≤2s convergence)', collGone.ok, collGone.ok ? `${collGone.ms}ms` : `still readable: ${collGone.r.text.slice(0, 60)}`)
  r = await req(A, 'GET', '/v1/collections')
  check('collection gone from list', !(r.json?.collections ?? []).some((c: any) => c.name === col), `${r.ms}ms`)

  const st = pick(setTimes)
  console.log(`\n=== RESULT [${LABEL}]: ${passed} passed, ${failed} failed ===`)
  console.log(`(sequential SET sample: p50=${st.p50}ms max=${st.max}ms)`)
  if (failures.length) {
    console.log('FAILURES:')
    failures.forEach((f) => console.log(`  - ${f}`))
  }
  await Bun.write(`/tmp/crud-suite-${LABEL}.json`, JSON.stringify({ label: LABEL, passed, failed, failures }, null, 2))
  process.exit(failed ? 1 : 0)
}

main()
