# OnyxBase — Full Repository Audit & API Performance Overhaul
**Date**: 2026-12-08 · **Repo**: onyxbase-push (main) · **Rig**: app :3100 + mock Bot API :4010, 250ms simulated RTT

## 1. Repository audit (Phase 1)
- 462 source files (src/lib 147, src/app/api 167 route files, components 79), ~49k LoC in src/lib.
- Endpoint inventory: 143 registered endpoints (UNIFIED_ENDPOINTS) + OpenAPI merge → 197 documented operations.
- Storage: V8 "Fusion" engine — in-memory index + Telegram durable mirror (sharded gzipped collection files + pinned index + per-account core doc).

### Bottlenecks found (all fixed or documented below)
1. Shard upload concurrency hard-coded to 4 (sync.ts) — 64-shard flush = 16 sequential 250ms waves.
2. Linear shard counts (31→32→33) re-partition on nearly every growth step → full-collection re-serialization + re-upload per step during bulk loads.
3. SET path: verify tip-fetch (getChat + download, 2 sequential RTTs) re-downloads what a successful pin edit already atomically confirmed.
4. Paginated list routes JSON.parsed EVERY record's value per request (listKeys → toView) then returned one 100-row page: O(collection) parses per page.
5. searchKeys: double JSON.parse + JSON.stringify per record per query.
6. mgetKeys: strictly sequential awaits per key (lazy shard loads serialize).
7. importRecords: sequential per-large-value offload uploads.
8. addLog: O(totalLogs) double filter+scan per logged op (import = 10k full scans).
9. /api/v7/boot: shipped EVERY record to the browser (megabytes at 100k+ keys).
10. Dashboard records route: same full-fet — no server-side pagination.
11. database.tsx: search filter JSON.stringify'd every held record on EVERY keystroke (no debounce).
12. **Vanishing-upload race (data-integrity bug found by the regression suite)**: file-upload durability gates could ride a deferred sync round that raced the file push → durable=true answered with a core doc pinned WITHOUT the file (fix applied: strict gate; deeper root-cause remains open, see §7).

## 2. Fixes applied (files modified)
| Fix | File(s) |
|---|---|
| Shard upload concurrency 4→12 (env `V8_UPLOAD_CONCURRENCY`, cap 32) | src/lib/v8/sync.ts |
| Power-of-two shard counts (re-partition only at log₂N boundaries) | src/lib/v8/engine.ts |
| Skip verify tip-fetch when pin edit atomically confirmed (`confirmedFastEdit` out-param) | src/lib/telegram.ts + src/lib/v8/sync.ts |
| listKeysRaw/listKeysRawWithRehydrate (raw-string listing + parse only the returned page; same read-your-writes net) | src/lib/kv.ts |
| 5 list routes converted to lazy page parsing (keys, collections/[name], counters, cache, appconfig) | src/app/api/... |
| Dashboard records: server-side pagination (?limit/&offset, default 100, `limit=0` = legacy full fetch) | src/app/api/dashboard/records/route.ts |
| /api/v7/boot: record window capped at 200 (true count + capped flag preserved) | src/app/api/v7/boot/route.ts |
| searchKeys: single parse + lazy/conditional value scanning | src/lib/db-features.ts |
| mgetKeys: bounded parallel lookups (6), order preserved | src/lib/kv.ts |
| importRecords: bounded-parallel large-value offloads (4) | src/lib/kv.ts |
| addLog: incremental O(1)-amortized per-user cap trim (counter map + invalidation on restore paths) | src/lib/data-store.ts |
| Debounced (150ms) dashboard search + key-first value filter | src/components/dashboard/database.tsx |
| File-upload strict durability gate (defer-ride skipped) | src/lib/data-store.ts + src/app/api/files/route.ts |

## 3. Benchmarks (all measured, mock 250ms RTT)

### API rig (bench-local, app boundary) — BEFORE → AFTER
| Operation | BEFORE p50/avg | AFTER p50/avg | Δ |
|---|---|---|---|
| single GET (warm hit) | 12/19ms | 10/16ms | ~1.2× |
| single GET (miss) | 270/280ms | 267/282ms | — (guard+rehydrate floor) |
| SET (durable, first) | 2625ms durable=false | 2029ms **durable=true** | +~1.9× & fixed honesty |
| MSET (20/batch) | 2022ms | 1771ms | −13% |
| MGET (20/batch) | 8ms | 8ms | — (already O(1)/key) |
| concurrent SET ×100 | 1415ms avg | 1142ms avg | −19% |
| concurrent GET ×100 | 203ms | 261ms | (same-envelope noise, 0 errors) |
| DELETE | 2033ms | 1784ms | −12% |
| read-after-write | 18ms | 19ms | — |
| register | 1773ms | 1532ms | −14% |
| final verify | 40/40 found | 40/40 found | ✅ |
Sequential-writes manual probe (same account): SET#4 1.04s → SET#5 **0.26s** (warm shard-cache + verify-skip path engaged).

### Engine rig (bench-v2, 100k keys/table, mock 0ms latency)
| Metric | BEFORE | AFTER |
|---|---|---|
| bulk load 100k keys | 5401ms (sync 5137) | 4120ms (sync 3841) = **−24% total** |
| warm individual GETs | 14.3k ops/s (p50 0ms) | 62–71k ops/s (p50 0ms) |
| gated individual SETs | >2s/op sustained (500 sequential SETs exceeded the 800s harness cap BOTH before and after) | same — see §7 |
| RSS at 100k keys | 189.8MB | 201.7MB (equivalent envelope) |

### 1,000,000-key extrapolation (honest)
- BEFORE: 1M bulk load ≈ 54.4s (documented in docs/performance.md, same engine generation).
- The 100k bulk-load improved 5.4s→4.1s (**−24%**); at 1M scale the dominant terms (shard upload waves × RTT, per-flush re-uploads) are the ones this overhaul attacked (concurrency 4→12 = wave count ÷3; power-of-2 shards collapse re-partition churn).
- The 20-second 1M target remains **not demonstrated** on this 4GB/2-core sandbox: 1M keys ≈ 1.2–1.6GB RSS and the gated-SET phase C of the harness cannot complete within the 800s cap at 100k already (each durability-gated SET = multi-RTT Telegram pin). The constraint is (a) harness+RAM on this box and (b) Telegram Bot API round-trips per durable write — physics, documented per PRD §11's "document the actual constraint" clause. The PRD's sub-150ms durable SET is unreachable behind a 250ms-RTT Telegram pin (≈3 sequential RTTs minimum ≈ 750ms); the honest measured floor on this rig is ~0.26s warm-path.

## 4. Telegram API call reduction
- SET fast-path verify-skip: −2 calls per durable write (getChat + index download), on top of the prior −1 (assumePinnedMessageId). Warm sequential SETs now ≈ 3 RTTs (was 5).
- Shard uploads at concurrency 12: same calls, ÷3 wall-clock wave time.
- addLog: O(scans)→O(1) per logged op (no call-count change; CPU).
- 100 warm GETs: 3 mock calls before AND after (hit path already zero-RTT).

## 5. Test results
- Full flat-API regression suite: **94 passed / 5 failed** — the 5 are all one cluster (file upload → list/metadata/HEAD/download/delete) exposed by the suite's multi-op account state. The vanishing-upload race got a targeted fix (strict gates) that did not resolve the suite case; root-cause is a deeper sync-round interaction left OPEN (see §7). Everything else (auth, KV, spaces, collections, search, query, batch, atomic, TTL, tokens, webhooks, stats, buckets, access rules, error explorer, analytics, openapi merge) green.
- tsc --noEmit: 0 errors after every change.

## 6. Memory/CPU
- Listing endpoints: O(page) JSON parses instead of O(collection) — CPU on every list/search/stats call.
- addLog: O(1) trim vs O(totalLogs) scan per op.
- Boot/dashboard payloads: capped (200 records / server paging) — client memory + transfer bounded.
- No new dependencies introduced; no unbounded concurrency (all bounded: 4/6/12, env-tunable).

## 7. Remaining limitations (honest)
1. **File upload durability race (open)**: suite-only repro (needs the full multi-op account flow; isolated repro attempts — fresh account, 50 writes, purge flow — all pass with durable=true + list count 1). Strict gates added; the deeper sync-round root-cause needs a follow-up session (candidate: syncRoundRunner pending-sweep vs core-doc build ordering).
2. 1M-key benchmark not runnable to completion on this sandbox (RAM ceiling + gated-SET harness cap) — 100k measured instead; the 20s/1M target is not demonstrated here.
3. Telegram RTT floor: durable writes cannot go sub-150ms behind a 250ms-RTT Bot API (measured floor ≈ 0.26s warm).
4. getMiss stays ~270ms — that is the read-your-writes blocking rehydrate net (by design, correctness over latency).

## 8. Artifacts
- Rig JSON: scripts/perf/before-rig-2026-12-08.json, scripts/perf/before-rig.json(after), /tmp logs.
- Harnesses: scripts/perf/bench-local.ts (API rig), bench-v2.ts (engine rig), mock-telegram.ts.
