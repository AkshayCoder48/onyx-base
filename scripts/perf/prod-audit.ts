/**
 * Production condition-audit for OnyxBase.
 * Reproduces the exact conditions a real hosted-app user creates:
 *   A. "Login burst" — the parallel read fan-out the dashboard fires on sign-in.
 *   B. Sequential CRUD the way a user clicks (SET/GET/UPDATE/DELETE, create
 *      collection, create record through the DASHBOARD endpoints).
 *   C. Concurrent writes (10 parallel SETs).
 *   D. Per-op Server-Timing capture when present.
 * Usage: bun scripts/perf/prod-audit.ts <base-url> <api-key> [label]
 */
export {}

const BASE = process.argv[2] || "https://onyxbase-chi.vercel.app"
const KEY = process.argv[3] || ""
const LABEL = process.argv[4] || "audit"
if (!KEY) {
  console.error("api key required")
  process.exit(1)
}

const H = { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" }

async function timed(
  label: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ label: string; ms: number; status: number; ok: boolean; serverTiming?: string }> {
  const t0 = performance.now()
  try {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: H,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    await res.text()
    const ms = Math.round(performance.now() - t0)
    const st = res.headers.get("server-timing") || undefined
    return { label, ms, status: res.status, ok: res.ok, serverTiming: st }
  } catch (e) {
    return { label, ms: Math.round(performance.now() - t0), status: 0, ok: false }
  }
}

function show(r: { label: string; ms: number; status: number; ok: boolean; serverTiming?: string }) {
  const flag = !r.ok ? " <-- FAILED" : r.ms > 5000 ? " <-- SLOW" : ""
  console.log(
    `  ${r.label.padEnd(38)} ${String(r.ms).padStart(6)}ms  HTTP ${r.status}${flag}${r.serverTiming ? `  server-timing=${r.serverTiming}` : ""}`,
  )
}

async function main() {
  const out: Record<string, unknown> = { label: LABEL, base: BASE, ts: new Date().toISOString() }

  console.log("=== A. LOGIN BURST (8 parallel dashboard reads, exactly like sign-in) ===")
  const burstStart = performance.now()
  const burst = await Promise.all([
    timed("GET /api/dashboard/records", "GET", "/api/dashboard/records?limit=50"),
    timed("GET /api/dashboard/stats", "GET", "/api/dashboard/stats"),
    timed("GET /api/dashboard/api-keys", "GET", "/api/dashboard/api-keys"),
    timed("GET /api/dashboard/collections", "GET", "/api/dashboard/collections"),
    timed("GET /api/dashboard/logs", "GET", "/api/dashboard/logs?limit=50"),
    timed("GET /api/dashboard/analytics", "GET", "/api/dashboard/analytics"),
    timed("GET /api/v7/boot", "GET", "/api/v7/boot"),
    timed("GET /api/dashboard/status", "GET", "/api/dashboard/status"),
  ])
  burst.forEach(show)
  const burstTotal = Math.round(performance.now() - burstStart)
  const burstMax = Math.max(...burst.map((b) => b.ms))
  console.log(`  BURST TOTAL: ${burstTotal}ms (slowest single: ${burstMax}ms)`)
  out.loginBurst = { total: burstTotal, max: burstMax, ops: burst }

  console.log("\n=== B. SEQUENTIAL CRUD (user-paced, 3-char values) ===")
  const seq: ReturnType<typeof timed>[] = []
  const c = `audit_${Date.now() % 100000}`
  seq.push(await timed("CREATE collection (dashboard)", "POST", "/api/dashboard/collections", { name: c }))
  seq.push(await timed("SET record k1='abc' (dashboard)", "POST", "/api/dashboard/records", { key: "k1", collection: c, value: "abc", valueType: "string" }))
  seq.push(await timed("GET k1 (dashboard list)", "GET", `/api/dashboard/records?collection=${c}&limit=50`))
  seq.push(await timed("UPDATE k1='def' (dashboard)", "PUT", `/api/dashboard/records/k1?collection=${c}`, { value: "def", valueType: "string" }))
  seq.push(await timed("GET k1 after update (v1)", "GET", `/v1/get/k1?collection=${c}`))
  seq.push(await timed("DELETE k1 (dashboard)", "DELETE", `/api/dashboard/records/k1?collection=${c}`))
  seq.push(await timed("GET k1 after delete (v1, expect 404)", "GET", `/v1/get/k1?collection=${c}`))
  seq.push(await timed("SET 3-char via v1", "POST", "/v1/set", { key: "smoke", namespace: "default", value: "abc" }))
  seq.push(await timed("GET 3-char via v1", "GET", "/v1/get/smoke?namespace=default"))
  seq.push(await timed("DELETE 3-char via v1", "DELETE", "/v1/delete/smoke?namespace=default"))
  seq.forEach(show)
  out.sequential = seq

  console.log("\n=== C. CONCURRENT WRITES (10 parallel SETs, distinct keys) ===")
  const concStart = performance.now()
  const conc = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      timed(`SET concurrent #${i}`, "POST", "/v1/set", { key: `conc${i}`, namespace: "default", value: `v${i}` }),
    ),
  )
  const concTotal = Math.round(performance.now() - concStart)
  conc.forEach(show)
  console.log(`  CONCURRENT TOTAL: ${concTotal}ms`)
  out.concurrent = { total: concTotal, ops: conc }

  console.log("\n=== C2. CONCURRENT WRITES SAME KEY (contention) ===")
  const conc2 = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      timed(`SET same-key #${i}`, "POST", "/v1/set", { key: "hotkey", namespace: "default", value: `w${i}` }),
    ),
  )
  conc2.forEach(show)
  out.concurrentSameKey = conc2

  console.log("\n=== D. CLEANUP ===")
  const cleanup = await Promise.all([
    ...Array.from({ length: 10 }, (_, i) => timed(`DEL conc${i}`, "DELETE", `/v1/delete/conc${i}?namespace=default`)),
    timed("DEL hotkey", "DELETE", "/v1/delete/hotkey?namespace=default"),
    timed(`DELETE collection ${c}`, "DELETE", `/api/dashboard/collections/${c}`),
  ])
  cleanup.filter((x) => !x.ok).forEach(show)
  console.log("  cleanup done")

  // summary verdict
  const allOps = [...burst, ...seq, ...conc, ...conc2]
  const failures = allOps.filter((o) => !o.ok)
  const slow = allOps.filter((o) => o.ok && o.ms > 5000)
  out.summary = {
    totalOps: allOps.length,
    failures: failures.map((f) => ({ label: f.label, status: f.status })),
    slowOps: slow.map((f) => ({ label: f.label, ms: f.ms })),
  }
  console.log(`\n=== VERDICT: ${allOps.length} ops, ${failures.length} failures, ${slow.length} slow (>5s) ===`)

  await Bun.write(`/tmp/prod-audit-${LABEL}.json`, JSON.stringify(out, null, 2))
  console.log(`(full json: /tmp/prod-audit-${LABEL}.json)`)
}

main()
