/**
 * Production latency benchmark for OnyxBase KV endpoints.
 * Usage: bun scripts/perf/prod-bench.ts <base-url> <api-key> [label]
 * Measures cold + warm GET/SET latency at the API boundary.
 */
export {}

const BASE = process.argv[2] || "https://onyxbase-chi.vercel.app";
const KEY = process.argv[3] || "";
const LABEL = process.argv[4] || "run";
const NS = "bench";

if (!KEY) {
  console.error("api key required");
  process.exit(1);
}

function pct(arr: number[], p: number): number {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

function stats(times: number[]) {
  return {
    n: times.length,
    avg: Math.round(times.reduce((a, b) => a + b, 0) / times.length),
    p50: Math.round(pct(times, 50)),
    p95: Math.round(pct(times, 95)),
    p99: Math.round(pct(times, 99)),
    max: Math.round(Math.max(...times)),
  };
}

async function timed(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ ms: number; status: number; ok: boolean }> {
  const t0 = performance.now();
  try {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${KEY}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    await res.text();
    const ms = Math.round(performance.now() - t0);
    return { ms, status: res.status, ok: res.ok };
  } catch (e) {
    return { ms: Math.round(performance.now() - t0), status: 0, ok: false };
  }
}

async function runBench() {
  const out: Record<string, unknown> = {
    label: LABEL,
    base: BASE,
    timestamp: new Date().toISOString(),
  };
  const getTimes: number[] = [];
  const setTimes: number[] = [];
  const delTimes: number[] = [];
  const errors: string[] = [];

  // Cold-ish first op (whatever instance state is)
  const first = await timed("GET", `/v1/get/bench:first?namespace=${NS}`);
  out.firstGet = first;

  // Warm single GET x20 on same key
  for (let i = 0; i < 20; i++) {
    const r = await timed("GET", `/v1/get/bench:first?namespace=${NS}`);
    if (r.ok) getTimes.push(r.ms);
    else errors.push(`GET status=${r.status}`);
  }
  out.warmGet = stats(getTimes);

  // Distinct-key GETs x20 (cache-miss path per key)
  const distinctTimes: number[] = [];
  for (let i = 0; i < 20; i++) {
    const r = await timed("GET", `/v1/get/bench:warm${i}?namespace=${NS}`);
    if (r.ok || r.status === 404) distinctTimes.push(r.ms);
    else errors.push(`GET-distinct status=${r.status}`);
  }
  out.distinctGet = stats(distinctTimes);

  // Small SET x20 (tiny value)
  for (let i = 0; i < 20; i++) {
    const r = await timed("POST", "/v1/set", {
      key: `bench:set${i}`,
      namespace: NS,
      value: { n: i, s: "tiny" },
    });
    if (r.ok) setTimes.push(r.ms);
    else errors.push(`SET status=${r.status}`);
  }
  out.set = stats(setTimes);

  // Read-after-write latency
  const rawTimes: number[] = [];
  for (let i = 0; i < 10; i++) {
    const w = await timed("POST", "/v1/set", {
      key: `bench:raw${i}`,
      namespace: NS,
      value: { i },
    });
    const g = await timed("GET", `/v1/get/bench:raw${i}?namespace=${NS}`);
    if (w.ok && g.ok) rawTimes.push(g.ms);
  }
  out.readAfterWrite = stats(rawTimes);

  // Cleanup deletes x10
  for (let i = 0; i < 10; i++) {
    const r = await timed("DELETE", `/v1/delete/bench:set${i}?namespace=${NS}`);
    if (r.ok) delTimes.push(r.ms);
  }
  out.delete = stats(delTimes);

  if (errors.length) out.errors = errors.slice(0, 5);
  out.errorCount = errors.length;

  console.log(JSON.stringify(out, null, 2));
}

runBench();
