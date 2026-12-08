/**
 * Onyx Base — request-performance instrumentation (PRD §11 Monitoring).
 *
 * Two layers:
 *
 * 1. REQUEST SPANS — `perfStart()` in a route, `p.span('auth')` …
 *    `p.report()` at the end. Emits:
 *      - a `Server-Timing` header on the response (standard, drillable in
 *        browser devtools / curl -v),
 *      - the existing structured completion log line gains a `perf` object
 *        with per-phase milliseconds,
 *      - nothing sensitive: no keys, no values, no tokens. Only phase names
 *        and durations.
 *
 * 2. GLOBAL COUNTERS — `perfCount.inc(name)`, `perfLatency(name, ms)`.
 *    Rolling window (reservoir of 256 samples per metric) surfaced by
 *    `/api/dashboard/diagnostics/perf` for operators: p50/p95/p99 per
 *    operation, Telegram call counts, cache hit rates, sync coalescing
 *    stats. All in-memory per instance (serverless = per warm instance).
 *
 * Design constraints:
 *   - Zero allocations on the fast path beyond one small object per request.
 *   - Never throws — instrumentation must not break the request it measures.
 *   - globalThis-cached (survives dev HMR).
 */

const RESERVOIR_SIZE = 256

interface Metric {
  n: number
  sum: number
  max: number
  /** Rolling samples (ms) — reservoir, newest last. */
  samples: number[]
}

interface PerfGlobal {
  metrics: Map<string, Metric>
  counters: Map<string, number>
}

const g = globalThis as unknown as { __onyxPerf?: PerfGlobal }
const perfGlobal: PerfGlobal = g.__onyxPerf ?? { metrics: new Map(), counters: new Map() }
g.__onyxPerf = perfGlobal

function metric(name: string): Metric {
  let m = perfGlobal.metrics.get(name)
  if (!m) {
    m = { n: 0, sum: 0, max: 0, samples: [] }
    perfGlobal.metrics.set(name, m)
  }
  return m
}

/** Record one latency sample (ms) under a metric name, e.g. `op:v1.get`. */
export function perfLatency(name: string, ms: number): void {
  try {
    const m = metric(name)
    m.n++
    m.sum += ms
    if (ms > m.max) m.max = ms
    if (m.samples.length < RESERVOIR_SIZE) {
      m.samples.push(ms)
    } else {
      // Reservoir sampling: overwrite a pseudo-random slot — uniform-ish
      // coverage of the recent window without unbounded memory.
      m.samples[Math.floor(Math.random() * RESERVOIR_SIZE)] = ms
    }
  } catch {
    /* never break the measured request */
  }
}

/** Increment a plain counter, e.g. `tg:getChat` or `cache:pinTextHit`. */
export function perfCount(name: string, by = 1): void {
  try {
    perfGlobal.counters.set(name, (perfGlobal.counters.get(name) ?? 0) + by)
  } catch {
    /* ignore */
  }
}

function pctOf(sorted: number[], p: number): number {
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return Math.round(sorted[idx])
}

export interface PerfMetricView {
  n: number
  avgMs: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
}

/** Snapshot of every metric + counter (for the diagnostics endpoint). */
export function perfSnapshot(): {
  metrics: Record<string, PerfMetricView>
  counters: Record<string, number>
  reservoirSize: number
} {
  const metrics: Record<string, PerfMetricView> = {}
  for (const [name, m] of perfGlobal.metrics) {
    const sorted = [...m.samples].sort((a, b) => a - b)
    metrics[name] = {
      n: m.n,
      avgMs: m.n ? Math.round(m.sum / m.n) : 0,
      p50Ms: pctOf(sorted, 50),
      p95Ms: pctOf(sorted, 95),
      p99Ms: pctOf(sorted, 99),
      maxMs: Math.round(m.max),
    }
  }
  const counters: Record<string, number> = {}
  for (const [name, n] of perfGlobal.counters) counters[name] = n
  return { metrics, counters, reservoirSize: RESERVOIR_SIZE }
}

// ─── Request span collector ──────────────────────────────────────────────────

export interface PerfCollector {
  /** Begin a phase (starts the clock for `name`). */
  span(name: string): void
  /** End a phase and record its duration. Idempotent-ish: ending twice
   * extends the same span (useful for rehydrate → retry flows). */
  end(name: string): void
  /** Total elapsed since perfStart(). */
  totalMs(): number
  /** `perf` object for the structured log line. */
  report(): Record<string, number>
  /** Standard `Server-Timing` header value. */
  serverTiming(): string
}

export function perfStart(): PerfCollector {
  const t0 = Date.now()
  const open = new Map<string, number>()
  const closed: Array<[string, number]> = []
  const p: PerfCollector = {
    span(name) {
      try {
        if (!open.has(name)) open.set(name, Date.now())
      } catch {
        /* ignore */
      }
    },
    end(name) {
      try {
        const start = open.get(name)
        if (start === undefined) return
        open.delete(name)
        closed.push([name, Date.now() - start])
      } catch {
        /* ignore */
      }
    },
    totalMs() {
      return Date.now() - t0
    },
    report() {
      const out: Record<string, number> = { totalMs: Date.now() - t0 }
      for (const [name, ms] of closed) out[name] = ms
      // Still-open spans (crash paths) report elapsed-so-far.
      for (const [name, start] of open) out[name] = Date.now() - start
      return out
    },
    serverTiming() {
      const parts: string[] = [`total;dur=${Date.now() - t0}`]
      for (const [name, ms] of closed) parts.push(`${name};dur=${ms}`)
      return parts.join(', ')
    },
  }
  return p
}
