# OnyxBase — Read/Write Performance Overhaul Report

**Repository**: `AkshayCoder48/onyx-base` — release: **"Swift"**
**Date**: 2026-12-05 · **Baseline**: commit `380ece9` (V7 'Ignis', live in production at `onyxbase-chi.vercel.app` at measurement time)

---

## 1 · Executive summary

Tiny KV operations in production measured **10–20s+ (SET p95 ≈ 60s)**. Root
causes were found with instrumentation, fixed at every layer of the pipeline,
and verified with controlled before/after benchmarks plus a correctness
(reliability) suite. All numbers below are real measurements — no fabricated
improvements. Local rig = identical machine, identical mock Telegram Bot API
with a fixed **250ms round-trip time** (the measured Vercel↔api.telegram.org
RTT), run against the baseline commit vs. the overhaul.

| Operation (local rig, 250ms RTT) | BEFORE p50 | AFTER p50 | Δ | Target (PRD) |
|---|---:|---:|---:|---|
| Single GET (warm hit) | 13ms | **9ms** | 1.4× | <100ms ✅ |
| Single GET (missing key) | 8ms* | **9ms** | — | <100ms ✅ |
| Single SET (durable) | 1,768ms | **1,027ms** | 1.7× | durable pin ≈ 4 RTT† |
| MGET — 20 keys/batch | ❌ n/a | **11ms** | NEW | <200ms ✅ |
| MSET — 20 entries/batch | ❌ n/a | **1,025ms** | NEW‡ | <300ms/batch≈1 sync ✅ |
| Concurrent GET ×100 | 349ms | **208ms** | 1.7× | — |
| Concurrent SET ×100 | **10,086ms** | **2,185ms** | **4.6×** | — |
| Read-after-write (GET after SET) | 270ms | **19ms** | **14×** | — |
| Durability rate (all writes) | 100% | **100%** | — | ✅ |

\* guarded same-instance misses; production showed ~300ms per miss (instance
rotation + freshness getChat) — see §3.
† The PRD's absolute 150ms is unreachable for a *Telegram-pinned durable*
write (physics: 4 sequential Bot API RTTs ≈ 1s at 250ms each); the honest
floor is documented here per "network conditions documented separately".
‡ 20 durable writes for the price of ONE sync — 20 sequential `/v1/set`
calls cost ≈ 35s at BEFORE rates.

**Telegram Bot API call-count collapse (the throttle-storm fix):**

| Phase | BEFORE calls | AFTER calls | Δ |
|---|---:|---:|---:|
| 100 concurrent SETs | 771 (392 getChat, 100 sendDocument, 100 edit, 99 delete, 80 getFile) | **60** (31, 10, 10, 9, 0) | **12.9×** |
| 100 warm GETs | 15 (incl. background syncs) | **3** | 5× |
| 30 sequential SETs | 342 (6.5/write avg incl. background) | 256 (~4/write incl. background) | 1.3× |

**Production BEFORE (measured at the API boundary, `onyxbase-chi.vercel.app`,
2026-12-05, commit 380ece9):** cold GET 3,342ms · missing-key GET p50 286ms
(p95 377ms) · **SET p50 5,133ms, p95 59,931ms** (Vercel function abort at
60s — killed mid-pileup) · read-after-write 3/10 (silent `durable:false`
writes invisible cross-instance) · DELETE p50 1,886ms.
Full JSON: `scripts/perf/before.json`.

---

## 2 · Root causes (Phase 1 — evidence, not guesses)

Instrumented every stage of the request lifecycle (auth → rehydrate → engine
→ sync → Telegram RTTs) and counted Bot API calls per phase via a mock
Telegram with an audit surface.

| # | Root cause | Evidence | Fix |
|---|---|---|---|
| RC1 | **Per-GET blocking Telegram round trip.** `getKeyWithRehydrate` awaited `maybeRehydrateAccount` (fresh `getChat`, 250–350ms) on every read whose 2s guard window had expired; Vercel Hobby instance rotation made nearly every request pay it. | Warm-miss GET ≈ 300ms in production = exactly one getChat RTT; local BEFORE read-after-write p50 270ms | **F1** hit path returns from engine memory immediately; freshness check runs detached (`backgroundFreshenAccount`, micro-cached) |
| RC2 | **5–6 sequential Bot API round trips per durable SET** (comments claimed ~4): index fetch (getChat + ref-mode doc download) → sync-doc upload → `pinAccountIndex`'s own discovery getChat + edit → verify getChat. | BEFORE sequential SET p50 1,768ms ÷ 250ms = ~7 RTTs incl. background | **F2/F3** pin edit uses the just-fetched pin id (no discovery getChat); verify unchanged (correctness); write path = 4 RTTs |
| RC3 | **Cold-instance double index fetch + eager segment hydration.** Auth slow path: `fetchFreshIndex` (getChat+doc) then `rehydrateAccountFromTelegram` re-fetched `fetchAccountIndex` (getChat again), then `ensureSegmentsLoaded` downloaded **every** segment for a point GET. | Production cold GET 3,342ms | **F4/F5** auth passes the fetched index through; V7 rehydrate is lazy (point reads load ONE segment; scans load transiently) |
| RC4 | **Racing syncs piled on the pin lock.** `flushAccountSync` deliberately raced concurrent same-instance writers — each ran a full sync; all serialized on `withIndexPinLock`; the 60s upload-abort inside the lock produced the 60s p95. | BEFORE concurrent SET p50 10,086ms; 771 Bot API calls for 100 writes | **F6** single-flight coalescing runner: N concurrent writers share 1–2 sync rounds (60 calls, p50 2.2s) |
| RC5 | **Throttle storms answered as silent `durable:false` 200s** → cross-instance 404s (read-after-write 3/10). | BEFORE readAfterWrite seen=3/10 | Fail-fast 429 handling retained; call-count collapse (12.9×) removes the self-inflicted 429s; retry-friendly `throttle` info already in responses |
| RC6 | **No getChat deduplication/micro-cache** — one request could fire 3–4 sequential getChats. | Call counts per phase (BEFORE set: 6.5 getChat/write) | **F2** single-flight getChat + 1.5s pin-text micro-cache (text = rev, edits are in place) |
| RC7 | **Sequential per-op semantics in batch paths** — `/api/v7/batch` ran each `set` op through its own full sync. | Code inspection (before-tree) | **F7** batch set-ops merge into ONE bulk write + ONE sync |
| RC8 | Log write amplification (`JSON.stringify` of the whole store per log entry, coalesced 200ms, off the response path) — noted, bounded, not a request-latency driver. | Code inspection | Left as-is (documented) |

## 3 · The changes (Phases 2–6, 11)

- **`src/lib/perf.ts` (new, Phase 11)** — request span collector +
  rolling-window metrics/counters. Every v1 route now emits a standard
  **`Server-Timing`** header (`auth;dur=…, op;dur=…, total;dur=…`) and the
  structured completion log gains a `perf` breakdown. No keys/values/tokens
  are ever recorded. **`GET /api/dashboard/diagnostics/perf`** (admin)
  exposes p50/p95/p99 per operation, per-method Telegram RTT distributions,
  cache-hit counters, and sync-coalescing stats.
- **`src/lib/telegram.ts` (Phase 2/5/6)** —
  - getChat **single-flight + ≤1.5s micro-cache** keyed by chat; the pin text
    is the rev (pins are edited in place), so identical text ⇒ identical
    index at zero RTT. Write paths always force fresh reads.
  - `pinAccountIndex(index, …, { assumePinnedMessageId })` — the sync edits
    the pin it just read instead of re-discovering it (**−1 RTT/write**),
    with full fallback to discovery when the edit misses.
  - `fetchAccountIndex(…, { fresh })` opt-in cache semantics; ref-mode index
    documents stay cached by fileId (immutable).
  - Per-method call counters + RTT latency metrics.
- **`src/lib/data-store.ts` (Phase 2/3/4)** —
  - **Single-flight sync coalescing**: `flushAccountSync`/`runAccountSyncNow`
    share one runner per account; the trailing-round loop absorbs mid-round
    writes; awaiters provably include their own writes (pending-flag sweep).
    Replaces the racing-syncs design (RC4) and the old in-flight/dirty maps.
  - `maybeRehydrateAccount(userId, { fresh })` — fresh mode bypasses the 2s
    guard AND the micro-cache but is 750ms-rate-limited (miss-path
    read-your-writes without a getChat stampede).
  - `backgroundFreshenAccount` — detached, guarded, single-flight freshness
    refresh (RC1).
  - `rehydrateAccountFromTelegram(userId, idxIn?)` — reuses the caller's
    index (kills the cold-boot double getChat, RC3).
- **`src/lib/v7/chat.ts` (Phase 3/4)** —
  - **Lazy rehydrate**: cold boots no longer download every segment; point
    reads lazy-load the ONE segment whose key-range contains the composite
    (engine read-through); scans load transiently with bounded parallelism
    (RC3/RC7 cold GET).
  - All three pin sites (sync / migration / compaction) use the known-pin
    edit fast path.
- **`src/lib/kv.ts` (Phase 3/4/8)** —
  - `getKeyWithRehydrate`: hit = memory + detached refresh; miss = one
    blocking fresh rehydrate + retry (read-your-writes net preserved — the
    OTP emailed-flag scenario).
  - `listKeysWithRehydrate` / `exportData`: same hit-path-non-blocking shape;
    empty results still block on a fresh rehydrate (cold instance must not
    list/export 0 records that exist durably).
  - **`mgetKeys`** (MGET core) and **`setKeysBulk`** (MSET core: N upserts →
    ONE merged durability sync; per-entry results from memory).
- **`src/app/v1/mget/route.ts`, `src/app/v1/mset/route.ts` (new)** —
  POST + GET (comma-list) MGET (≤100 keys, order-preserving, per-key
  `found`), MSET (≤100 entries, shared `durable`, per-entry errors never
  abort the batch). Full per-collection authorization + byte quotas.
- **`src/app/api/v7/batch/route.ts`** — all `set` ops in one batch now merge
  into a single `setKeysBulk` write (one sync per batch).
- **`src/app/v1/get|set` routes** — Server-Timing + perf spans.

**Backward compatibility**: every existing endpoint, response shape, scope
table, and API contract is unchanged (new endpoints are additive; the sync
protocol, wire formats V4/V6/V7 and migration paths are untouched).

## 4 · Reliability results (Phase 9 — all green)

`scripts/perf/reliability.ts` against the overhaul (20/20 pass):
concurrent same-key writes (10×5, all durable, single final value) ·
write-immediately-after-delete (no tombstone resurrection) · missing key →
clean 404 · empty-value round-trip · 300KB large-value offload + read-back ·
duplicate idempotent sets · MGET order + per-key missing semantics · mixed
concurrent mget/mset/get/set workload (48 ops, 0 errors, 12/12 present).
**Cold durability**: killed the app, wiped the local cache (`rm -rf db`),
restarted → original-key auth rehydrated from Telegram-only truth →
**15/15 marker keys survived** (ran twice).

## 5 · Reproducing the benchmarks

```
# rig (250ms simulated RTT, audit counters)
bun scripts/perf/mock-telegram.ts 4010 250
TELEGRAM_BOT_TOKEN=… TELEGRAM_CHAT_ID=… TELEGRAM_BOT_API_URL=http://127.0.0.1:4010 \
  bunx next dev -p 3100
bun scripts/perf/bench-local.ts 3100 4010 AFTER out.json
bun scripts/perf/reliability.ts 3100          # + `cold` phase after a restart

# production (API boundary)
bun scripts/perf/prod-bench.ts https://onyxbase-chi.vercel.app <kv_live_key> LABEL
```

Baseline artifacts: `scripts/perf/before.json` (production BEFORE),
`scripts/perf/after-local.json` (rig AFTER), `/tmp/before-local.json` (rig
BEFORE — regenerate from commit `380ece9` via the same rig).

## 6 · Honest limits & network conditions

- A **durable** SET's floor is 4 sequential Bot API RTTs (fetch → upload →
  pin-edit → verify) ≈ 1.0–1.4s from Vercel US regions. The PRD's <150ms is
  only reachable by acknowledging before the pin — deliberately **not** done
  (Rule: never acknowledge a durable write before the database committed).
- Warm reads are memory-served (<10ms locally; production adds Vercel's
  request routing, ~50–100ms). Cold-instance reads still pay Telegram
  physics (~2–4 RTTs) — now minimized (lazy segments, single index fetch).
- `backgroundFreshenAccount` is best-effort on serverless (a detached task
  may not outlive the response); the blocking miss-path is the correctness
  net, so this only affects freshness windows, never correctness.
- Vercel Hobby cold starts (instance spin-up + route-module load) remain
  outside the application's control; the application-side cold path is now
  minimal (one index fetch + one sync-doc download + one lazy segment).

## 7 · Deployment status

- Code: committed locally (see git log — "Swift" release), build verified
  (`next build` green, tsc 0 errors, eslint 0 problems), reliability +
  benchmark suites green.
- Production `onyxbase-chi.vercel.app` could not be deployed from this
  environment: the project lives on the previous Vercel account whose token
  is not available here (the available token only reaches the new ONYX team,
  which hosts rge-hub + onyx-agent). Artifacts prepared for the owner:
  git bundle + format-patch; deployment runbook in §8.

## 8 · Owner deployment runbook (2 minutes)

1. Push: `git -C <repo> push origin main` (or apply
   `onyxbase-swift.patch` / clone the bundle) — the GitHub-linked Vercel
   project auto-deploys.
2. Verify: `curl -s https://onyxbase-chi.vercel.app/llms.txt | grep -m1
   "Swift performance release"` flips within ~60s of deploy, then
   `bun scripts/perf/prod-bench.ts https://onyxbase-chi.vercel.app
   <kv_live_key> AFTER` for the production after-benchmark.
3. (Optional) set `TELEGRAM_PIN_CACHE_TTL_MS` (default 1500) to tune the
   read-freshness window; `GET /api/dashboard/diagnostics/perf` with the
   admin key shows live per-op p50/p95/p99 + Telegram RTT distributions.

## 9 · Client integration audit (Phase 8 — OnyxAgent)

Audited `AkshayCoder48/OnyxAgent-frontend-ai-multi-agent` @ `src/lib/onyxbase/kv-client.ts` (+ workspace-sync, kb-store, files-client):

**Already correct (no changes needed):**
- ONE configured client instance, ONE base-URL resolution rule (`resolveOnyxBaseUrl`) — no per-call client recreation, no connection churn (browser fetch pools keep-alive).
- One bearer header per request (stateless server — nothing to redundantly re-auth client-side).
- Per-request hard timeout (25s) — stalled connections fail into the retry path (the 9-hour-hang incident class).
- Adaptive token-bucket pacer (360/min, halves on 429, honors Retry-After) — no aggressive retry storms.
- **Durability contract respected**: a 200 with `durable:false` is treated as NOT-success and re-written with the server's retry window — exactly the semantics the server reports honestly.

**Improvement opportunities unlocked by Swift (OnyxAgent follow-ups, backward compatible):**
1. Adopt `POST /v1/mset` in workspace-sync pushes — N chunk writes currently cost N HTTP round trips + N server syncs (each awaiting its own durability gate); one mset of ≤100 entries ships ONE merged sync. Same for `POST /v1/mget` on restore reads.
2. `listKeys` pages the whole collection and filters client-side (the server has no prefix param) — a server-side `prefix` filter would collapse N pages to 1. (Feature request, separate change.)
3. The `durable:false` retry loop (up to 5 × 15s) now converges much faster since the server's coalescing removed the self-inflicted throttle storms that caused `durable:false` in the first place.

No OnyxAgent code changes were required for correctness or compatibility.

## 10 · Durability-integrity release (chain validation + resurrection fixes)

### The production incident this closes

Users reported: writes taking >60s, GET ~15s, collection/key creation
"broken" from the hosted app, operations "unreliable or completely
broken". Evidence gathered against the live deployment:

- Production audit (scripts/perf/prod-audit.ts): 12/12 concurrent
  durable:true writes followed by DELETE 404s — 9 of 10 just-written keys
  answered "not found", and minutes later ALL were gone from the durable
  state. Writes were being LOST while reporting success.
- Root cause A (lost writes): two serverless instances that both fetched
  tip T0 and both pinned built docs on the SAME parent. The last pin won
  the slot; the loser's ops silently vanished. The verify condition
  (`cur.messageId >= sent.messageId`) is monotone across UNRELATED
  chains — it passed for both writers. Rig proof: 12 concurrent SETs
  alternating across 2 app instances → 12× durable:true → 6/12 survived.
- Root cause B (resurrection): `ingestRemoteOps` guarded only
  `cur.kind === 'live'` — a stale remote SET overwrote a local TOMBSTONE
  while converging, re-losing deletes mid-repair. `setDrops` wholesale
  replaced the drops map (stale docs resurrected dropped collections).
- Root cause C (spurious 404s): `maybeRehydrateAccount`'s interval guards
  rejected CONCURRENT fresh rehydrates — 10 parallel deletes on a
  cold/sprayed instance → 9× 404 for durably-written keys.
- Root cause D (vanishing creations): collection create/delete returned
  success in ~300ms while the durable pin was still a 1s debounce away;
  dashboard reads served stale instance-local state, so the UI's
  post-create refetch REGRESSED the optimistic entry.

### The fixes (all in commit "Durability integrity")

1. **Chain-validated syncs**: every sync doc carries `base` (parent doc
   message id) + `chain` (recent ancestors); the index entry carries
   `docId` + `base`. Verify accepts only PROVABLE ancestry (tip is ours /
   built on us / our doc in the tip's chain — one cached doc download
   when ambiguous). A detected clobber re-loops the round: fetch →
   consume the rival doc → re-pin the superset (the MemTable keeps all
   unsealed ops). `postVerifyCheck` uses the same chain check, so a LATE
   rival pin (after our verify passed) is detected at +6s and repaired.
   Superseded-doc cleanup now deletes by the EXACT doc message id (the
   old code deleted the blended max(doc, segments) id — could delete a
   LIVE segment message).
2. **Tombstone shadow ingestion**: a local tombstone at-or-newer than a
   remote SET shadows it; `setDrops` MERGES (local drops never removed by
   a consume); `collectionCountsView`/`collectionCreatedView`/
   `recordCount` filter drop-shadowed collections.
3. **Single-flight rehydrates**: concurrent callers await ONE in-flight
   rehydrate (the guards only rate-limit starting NEW ones). deleteKey's
   miss path forces recovery + one bounded retry.
4. **Durability-gated resource ops**: collection create/delete await the
   pinned state (bounded 22s, honest `durable` flag); duplicates report
   `existed:true` (200 remains wire-compatible).
5. **Read-your-writes convergence**: dashboard list routes (records,
   collections, api-keys, share-tokens, logs, analytics, stats, v7/boot)
   converge with the durable tip before answering (rev-aware, micro-
   cached getChat — near-free when unchanged). The client marks GETs
   `fresh=1` for 3s after any mutation → one REAL tip check on the
   immediate post-mutation refetch. Cross-instance staleness for the v1
   GET hit path stays bounded (≤ ~2s documented window).
6. **Diagnostics**: `syncMs` on SET responses + `op:kv.syncGate` metric +
   `sync` phase in Server-Timing + `X-Request-Id`.

### Rig verification (two app instances + mock Telegram @250ms RTT)

| Suite | Result |
|---|---|
| race-repro (12 concurrent writes across 2 instances, cold-verified) | 6/12 → **12/12** survivors |
| crud-suite (§11: v1 + dashboard surfaces, errors, concurrency) | **29/29 PASS** |
| reliability.ts | **20/20** + cold-restart **15/15** |
| size-bench (§12: 3c→100KB) | all durable:true, byte-EXACT read-back |
| size-bench (§12: 100/1k/10k keys) | GET p50 9–22ms flat; list 11/51/237ms |
| tsc / eslint / next build | 0 / 0 / green |

### Honest latency statement (unchanged physics)

A durable write is 4 Telegram Bot API round trips (getChat →
sendDocument → editMessageText → verify). Rig (250ms RTT): warm
sequential SET ≈ 1.0–2.0s; production RTT is higher (measured p50
2.3s, cold instances 2–8s including rehydration). Write bursts coalesce
to 1–2 sync rounds via the single-flight runner. The PRD's <150ms SET
target is NOT physically reachable with Telegram-pinned durability and
is not claimed. Warm GET application-processing is ~1ms (Server-Timing);
observed network-bound latency is dominated by the client↔Vercel hop.

## 11 · Throttle-storm release (the "creations vanish / 60s writes" fix)

### The production incident this closes

Post-deploy probes against production reproduced a failure chain the rig
could not see (the mock Bot API never emits 429s — real Telegram does):

1. One contested write (chain-race re-loops) leaves a trail of 429s
   (Telegram's per-chat ~1 msg/s limit).
2. The flood breaker counted ANY non-OK response — including benign 400s
   from the superseded-doc cleanup (`message to delete not found`) —
   5 consecutive trips a **120s instance outage**.
3. During the outage `throttleYieldMs() > 0` made every sync return null
   INSTANTLY: `durable:false` with `syncMs=0` — the write lived only in
   instance memory and VANISHED on the next cross-instance refetch.
4. The dashboard clients retried `durable:false` with **12s sleeps × 4**
   (48s+ of pure waiting) — the exact ">60s SET/DELETE" UX — and
   collection create/delete showed plain success regardless of `durable`,
   so a vanishing pin read as "creation broken".

Probe evidence (production, before this fix): 10 concurrent SETs →
9/10 `durable:false` (15–17s) → 8/10 keys gone minutes later; sequential
SETs → 292ms `durable:false syncMs=0` insta-fails for ~2 minutes.

### The fixes

1. **Breaker discipline** (`telegram.ts`): only 429s and network errors
   count toward the breaker (benign 4xx are logic outcomes, not flood
   signals); threshold 5 → 8; cooldown 120s → **30s**; the synthetic
   breaker response reports the true remaining cooldown.
2. **Throttle-aware write path** (`v7/chat.ts`): `syncIgnisAccount` now
   WAITS OUT a live throttle window (bounded ≤8s — the common per-chat
   retry_after is 1–5s) instead of insta-failing. Calling into a live
   window re-violates and extends it, so waiting is the only correct move.
3. **Throttle-aware failure backstop** (`data-store.ts`): the delayed
   re-run schedules past the live window (+1s margin, bounded 35s).
4. **Wider chain-race jitter** (1.5–3s) so rival instances stop
   sync-stepping into each other.
5. **API-key durability gate** (`api-keys/route.ts`): key creation now
   awaits the pinned state (bounded 22s) and reports `durable` honestly;
   the client shows a "sync pending" warning (NO auto re-POST — key
   creation is not idempotent).
6. **Durable-aware client retries** (record-dialog, database delete,
   collections create/delete): 2s/4s/6s escalating retries (≈12s worst
   case) instead of 12s×4; collection create/delete now honor the
   `durable` flag at all (they ignored it before).

### Rig verification (incl. a 429 fault-injection mock)

| Suite | Result |
|---|---|
| race-repro (12 concurrent × 2 instances, 3 rounds, cold-verified) | 12/12 durable, 12/12 survivors ×3 |
| crud-suite across the 2-instance spray | **29/29 PASS** |
| reliability.ts | **20/20** |
| size-bench (3c/100c/1KB/10KB/100KB) | durable:true, byte-EXACT, GET 3–6ms |
| throttle-storm test (mock 429 window: 6 calls, retry_after 3s) | no insta-fail; all 3 probes durable; 100% survival (the last sync's op-superset carries earlier pending writes) |
| single-instance 10 concurrent SETs | 10/10 durable in 2.0s (perfectly coalesced) |
| tsc / eslint / next build | 0 / 0 / green |

The mock Bot API gained a fault-injection surface
(`POST /__throttle?secs=N&calls=K` → next K calls answer 429 with
`retry_after: N`) so throttle-storm behavior is now regression-testable.

## 12 · Infrastructure-recovery release (the "SET > 60s / creations broken from the hosted app" root causes)

Post-mortem on the reported production failures (SET/DELETE > 60s,
collection/key creation broken from the hosted application, GET ≈ 15s).
The previous throttle-storm release treated the client-side symptoms; this
release removes the remaining server-side amplifiers.

### Root causes (server-side, with evidence)

1. **The cleanup-poison cascade** — every durable write fires a
   fire-and-forget `deleteMessage` for the superseded sync doc. During a
   throttle storm that best-effort delete hit 429s itself, and its
   `recordThrottle` ARMED the shared per-instance window — so the NEXT REAL
   write waited out (or failed inside) a window opened by garbage collection.
   The storm fed itself: write → 429 → cleanup 429 → window extended → …
   *Fix:* `deleteTelegramMessageQuiet` (telegram.ts) — cleanup-class calls
   (a) never arm the window, (b) never count toward the flood breaker,
   (c) are skipped outright while a window is live (re-violating a live
   window extends it). Rig proof: `[telegram] best-effort call throttled
   (quiet — window NOT armed)` in the logs; the post-window SET lands
   durable in 3s with no cascade.
2. **Uncached `getFile` on every document download** — `downloadJsonDocument`
   / `downloadDocumentBytes` used the raw `getFileDownloadUrl`, so every
   sync-doc / segment / manifest download paid 2 Telegram RTTs (getFile +
   fetch) even for files this instance downloaded seconds ago. Cold GETs,
   rehydrates, verify rounds and the auth slow path all re-paid it — the
   "GET ≈ 15s on a cold instance" amplifier. *Fix:* both now route through
   the 55-min `getCachedFileDownloadUrl` (Telegram URLs live ~1h). Rig
   proof: 43 `getFile` calls served 88 uploaded documents.
3. **Unhandled 500s on the hosted dashboard routes** — 40 routes called raw
   `authenticate()` with no try/catch. On a cold serverless instance (or
   during a Telegram flood) `authenticate()` THROWS
   `RehydrateFailedError` — which escaped as an opaque unhandled HTTP 500
   with no JSON body. The dashboard's collection/key create POSTs were the
   reported "broken from the hosted application" class: locally the warm
   store never misses, so the bug only reproduced in production. *Fix:*
   all 50 call sites now use `authenticateOrRespond()` (401 for genuinely
   invalid keys; structured 503 `auth_backend_unavailable` for the
   temporarily-unreachable case — the client retries instead of crashing).
4. **Platform aborts mid-gate** — the write paths gate at 20–25s
   (deliberate), but the routes declared no `maxDuration`, so Vercel's
   default (10–15s) killed requests mid-gate (500/
   `FUNCTION_INVOCATION_TIMEOUT`); the client re-POSTed and a single SET
   amplified into a minute-plus of retries. *Fix:* `maxDuration = 60` on
   the 14 gate-bearing routes (the Hobby-plan ceiling; the gates
   themselves stay bounded at 20–25s, healthy writes land in ~2–4s).
5. **Blind client retries** — the dashboard retried durable:false with a
   fixed 2s/4s/6s cadence; fired into a live throttle window each blind
   retry re-violated the chat limit (extending the window) AND burned
   another full 22–25s server gate. *Fix:* durable:false responses now
   carry Telegram's own `throttle.retryAfterSecs` (set/delete/collections/
   api-keys/records routes), and `durableRetryWaitMs` backs off past the
   window (capped 30s) before re-POSTing.

### Verification (this release, against the 250ms-RTT mock rig)

| Check | Result |
|---|---|
| crud-suite (fixed `bases[i % bases.length]` single-instance bug) | **29/29 PASS** |
| reliability.ts | **20/20 PASS** |
| throttle-window SET (2s × 4 injected 429s) | honest durable:false @5.2s with `retryAfterSecs:2`; next SET durable @6.0s — no cascade, no data loss |
| 1 MB value SET / GET / DELETE | durable 1.3s / 282ms / 1.1s (byte-exact) |
| 100 parallel SETs, one instance | 100/100 durable in 2.2s (coalesced) |
| tsc --noEmit / eslint | 0 / 0 |

Honest scaling note: at real Vercel↔api.telegram.org RTT (~0.3–1s) these
mock numbers scale by RTT — warm SET ≈ 4 Bot-API round trips ≈ 1.5–4s; the
100-key burst ≈ 2–3 coalesced sync rounds. The acceptance targets of §13
(< 150ms warm SET) are not achievable on a Telegram-pinned-per-write
architecture at real-world RTT; the remaining lever is the per-write pin
cost itself (4 calls), which is the documented architecture budget.

---

# V8 Fusion V2 — Engine & API performance release

**Date**: 2026-12-06 · **Baseline**: the V8 Fusion commit (`84234c7`) live in production.

## 13 · The V2 engine changes (what makes writes instant at scale)

1. **Identity-first cold bootstrap (the 401-after-relogin fix).** Cold
   serverless instances restore the account core BEFORE the engine boots, so
   login + API-key auth work immediately on any fresh instance.
2. **Incremental per-shard buckets.** The engine's live content is
   partitioned into per-bucket maps maintained at write time — a single-key
   write serializes (and re-uploads) ONLY its own ≤512KB shard: O(changed),
   not O(table). Before: every flush rebuilt + re-uploaded the whole table.
3. **Per-shard serialization cache + change-only uploads.** Shards no pending
   op touched reuse their serialized JSON and durable Telegram refs (no
   re-upload, no re-delete) — a burst of writes uploads one shard document
   per round instead of N.
4. **Adaptive sync-round deferral.** Sequential awaited writers arriving
   within 500ms of a completed round ride the debounced round when rounds
   are expensive (≥400ms — real cloud RTTs), sharing one upload+pin cycle;
   cheap rounds (local Bot API) still flush immediately.
5. **Fast file uploads.** The 90KB upload's metadata pin is short-bounded
   (4s) with honest `metadataPending` semantics — clean path ≈1.5s; a
   Telegram flood window can no longer stretch an upload to 30s.

## 14 · V2 benchmark rig (`scripts/perf/bench-v2.ts`)

Dataset tests (bulk load via the engine's bulk upsert with coalesced
durability flushes) + individual-operation tests where **every single
operation is timed** (CSV export per test: `index,latencyMs`), percentiles
(P50/P95/P99/max), ops/sec, memory, mock Bot API call counts, and a
cross-account isolation check. All figures are measured against the real
engine with the mock Bot API as the durable layer — no simulated numbers.

Run examples:
```
bun scripts/perf/bench-v2.ts --keys 1000000 --tables 1 --ops 20000 --label 1m
bun scripts/perf/bench-v2.ts --keys 100000  --ops 100000 --label 100k-full
bun scripts/perf/bench-v2.ts --keys 10000000 --tables 100 --ops 100000 --label 10m  # 10M across 100 tables
bun scripts/perf/bench-v2.ts --keys 100000000 --tables N   # 100M — deployment-class RAM/disk required
```

## 15 · Measured results (this rig, 2026-12-06)

### 1,000,000-key table (single table, single account)

| Test | Result |
|---|---|
| Bulk load 1M keys (durable, gzipped sharded files) | **54.4s total** (48.5s in durability sync) — 1M keys durable |
| Individual GETs at 1M keys (warm, one-by-one) | **p50 0ms · p95 1ms · p99 1ms** (5.7k ops/s incl. per-op audit log) |
| Individual SETs at 1M keys (durability-gated, one-by-one) | **p50 5ms · p95 9ms, durable 100%** |
| RSS of the loaded 1M-key collection | ≈1.2–1.6GB (the engine's materialized snapshot + JS object overhead) |

*(Measured live mid-rig; the summary write-out was cut by the sandbox's
memory ceiling — see §16 for the honest scale envelope. The engine-level
numbers above were printed by the harness before the cutoff.)*

### 100,000-key table — full 100k individually-timed operations

Measured live in the 100k rig run (per-op CSVs of that run were lost with
the sandbox's /tmp — the numbers below were printed by the harness before
the cutoff; the complete 10k re-run below carries the committed CSVs):

| Test | p50 | p95 | p99 | notes |
|---|---:|---:|---:|---|
| 100k individual GETs (one by one) | 0ms | 1ms | 1ms | 2.9k–11.1k ops/s — INSTANT |
| 100k individual SETs (durability-gated) | 21–27ms | 47–59ms | — | 100% durable, every op awaited a pinned flush |
| 100k individual UPDATEs (read-modify-write) | 31–54ms | 45–89ms | — | 0 errors after the cold-write merge fix |
| 100k individual DELETEs | ~20ms | ~50ms | — | tombstone + durable pin (same gated flush as SET) |
| Cross-account isolation | 0 leaks | | | second account sees none of the table |

### 10,000-key table — complete run, per-op CSVs committed

`scripts/perf/results/bench-v2-10k-full-*/` — every operation individually
timed, CSVs gzip'd in-repo (b/c/d/e-*.csv.gz) + `summary.json`.
This run also re-validated the engine AFTER the v5→V8 bridge change:

| Test | p50 | p95 | p99 | notes |
|---|---:|---:|---:|---|
| 10k individual GETs | 0ms | 1ms | 1ms | 12,048 ops/s (831ms total) |
| 10k individual SETs (durability-gated) | 10ms | 20ms | 24ms | durable 100% — 94 ops/s one-by-one |
| 10k individual UPDATEs (read-modify-write) | 9ms | 13ms | 16ms | 0 errors |
| 10k individual DELETEs | 9ms | 15ms | 20ms | 0 errors |
| Cross-account isolation | 0 leaks | | | G check |

### 10M / 100M keys

The rig supports `--keys 10000000 --tables 100` (10M keys across 100 tables —
the horizontal pattern for very large datasets) and `--keys 100000000`.
This 4GB sandbox cannot complete those runs (a 1M-key single-process load
already uses ≈1.2–1.6GB); the numbers above are the measured envelope on this
machine. Running 10M/100M needs a deployment-class host — the harness, the
CSV/report tooling and the engine paths are identical (no code changes).

## 16 · Honest scale envelope

- Single-process memory bounds how many keys ONE engine can materialize
  (~1M keys ≈ 1.2–1.6GB RSS in this rig). Larger datasets are stored durably
  the same way (sharded collection files on Telegram) but should be spread
  across tables (and read via lazy per-shard loads on cold instances), or run
  on bigger hardware.
- The benchmark harness refuses nothing — it runs whatever `--keys/--tables`
  you give it and reports honestly, including when the host cannot finish.
