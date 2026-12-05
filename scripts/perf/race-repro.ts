/**
 * OnyxBase rig — multi-instance write-race reproducer (two-phase).
 *
 * Phase "write":  N concurrent SETs alternating across instances A and B
 *                 (simulating Vercel instance spray). Reports durable counts.
 * Phase "verify": GET every key through a COLD instance (restarted, local db
 *                 wiped) — its miss path rehydrates from the durable Telegram
 *                 tip, so the count is the durable truth, not writer memory.
 *
 * Usage:
 *   bun scripts/perf/race-repro.ts write  <portA> <portB> <apiKey> [N] [round]
 *   bun scripts/perf/race-repro.ts verify <portCold> <apiKey> [N] [round]
 */
export {}

const MODE = process.argv[2] || "write"
// write: script write <portA> <portB> <apiKey> [N] [round]
// verify: script verify <portCold> <apiKey> [N] [round]
const KEY = MODE === "write" ? process.argv[5] : process.argv[4]
if (!KEY) {
  console.error("api key required")
  process.exit(1)
}
const H = { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" }

async function timedFetch(base: string, path: string, method = "GET", body?: unknown) {
  const t0 = performance.now()
  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: H,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { ms: Math.round(performance.now() - t0), status: res.status, ok: res.ok, body: text.slice(0, 200) }
  } catch (e) {
    return { ms: Math.round(performance.now() - t0), status: 0, ok: false, body: String(e) }
  }
}

async function main() {
  if (MODE === "write") {
    const A = `http://127.0.0.1:${process.argv[3]}`
    const B = `http://127.0.0.1:${process.argv[4]}`
    const N = Number(process.argv[6] || 12)
    const round = Number(process.argv[7] || 0)
    const keys = Array.from({ length: N }, (_, i) => `rr${round}_k${i}`)

    // Warm BOTH instances on this account.
    await timedFetch(A, "/v1/get/warmup?namespace=default")
    await timedFetch(B, "/v1/get/warmup?namespace=default")

    // Concurrent write burst alternating across instances.
    const bases = [A, B]
    const writes = await Promise.all(
      keys.map((k, i) =>
        timedFetch(bases[i % bases.length], "/v1/set", "POST", { key: k, namespace: "default", value: `val_${k}` }),
      ),
    )
    const durable = writes.filter((w) => w.ok && w.body.includes('"durable":true')).length
    const ok = writes.filter((w) => w.ok).length
    const slow = writes.filter((w) => w.ms > 5000)
    console.log(
      `WRITE round ${round}: ok=${ok}/${N} durable=${durable}/${N}` +
        (slow.length ? ` slow(>5s)=${slow.length}` : ""),
    )
    writes.forEach((w, i) => {
      if (!w.ok) console.log(`  write[${i}] FAILED status=${w.status} ms=${w.ms} ${w.body.slice(0, 120)}`)
    })
  } else if (MODE === "verify") {
    const C = `http://127.0.0.1:${process.argv[3]}`
    const N = Number(process.argv[5] || 12)
    const round = Number(process.argv[6] || 0)
    const keys = Array.from({ length: N }, (_, i) => `rr${round}_k${i}`)
    let survived = 0
    const missing: string[] = []
    for (const k of keys) {
      const r = await timedFetch(C, `/v1/get/${k}?namespace=default`)
      if (r.ok) survived++
      else missing.push(k)
    }
    console.log(`VERIFY round ${round}: durable survivors = ${survived}/${N}`)
    if (missing.length) console.log(`  LOST: ${missing.join(", ")}`)
    await Bun.write(`/tmp/race-verify-${round}.json`, JSON.stringify({ round, survived, total: N, missing }, null, 2))
  }
}

main()
