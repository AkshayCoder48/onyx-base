# V8 Fusion — Architecture

> One engine. Two interfaces (website + Telegram bot). Collections as small
> text files. Instant operations.

V8 Fusion is the OnyxBase storage architecture introduced in this repo. It
replaces the V7 'Ignis' LSM-Tree with a **collection-text-file** layout that
matches how the Telegram Bot API actually behaves: uploading a 100–300KB
document is nearly instant, so a database whose write unit is a small text
file gets near-instant durable writes.

```
database/
├── collections/
│   ├── users.txt          ← ONE gzipped JSON text document per collection
│   ├── settings.txt          (sharded by key-hash when large)
│   ├── projects.txt
│   ├── sessions.txt
│   └── analytics.txt
│
├── files/                 ← binary blobs as Telegram documents
│   ├── images/               (chunked uploads, manifest-based)
│   ├── documents/
│   └── media/
│
└── system/
    ├── indexes.json       ← the PINNED index message: per-collection
    │                          rev + shard file_ids (the discovery root)
    ├── metadata.json     ← the account "core" doc (identity manifest)
    └── version.json      ← the architecture version marker
```

The physical representation of each `.txt` file is a Telegram document
(gzipped JSON), addressed by immutable `file_id`; the pinned index message in
the chat maps every account to its core doc + its collections.

## The write path (truthful durability)

```
put() → in-memory pending overlay (INSTANT — the value is readable
        immediately, read-your-writes)
      → debounced, coalesced flush (syncV8Account):
          1. fetch pinned index (rev map — one getChat, micro-cached)
          2. reconcile: install newer remote refs (no downloads on the
             single-writer path); mirror remote drops
          3. rewrite ONLY dirty collections: upload the affected shard
             files (write-and-replace — unaffected shards/collections/
             accounts are never touched)
          4. upload the core doc when identity changed
          5. pin the new index entry (atomic pointer swap)
          6. verify: re-fetch the pin; our refs must be the ones it now
             carries — a rival that pinned between our steps is detected
             and we LOOP (merge-first, re-upload the superset — no write
             is ever lost)
          7. confirm: fold the durable base into the engine, clear the
             pending overlay, quietly delete superseded docs
```

An API response carries `durable: true` only after step 6 succeeded.
`durable: false` is honest (retryable) and surfaced by the UI.

## The read path

- Warm reads are **in-memory Map lookups** (microseconds).
- A cold collection lazily downloads **only its own files** (never the
  whole database), then stays materialized under the LRU byte budget
  (`V8_MATERIALIZE_BUDGET_BYTES`, default 48MB).
- Full scans of huge accounts stream shard-by-shard (parse → emit →
  release) so RAM stays bounded no matter the dataset size.

## Sharding (large collections never slow small ones)

Collections larger than `V8_SHARD_TARGET_BYTES` (default 512KB raw) split
into `min(64, ceil(bytes/512KB))` shards by deterministic key-hash
(FNV-1a). A single-key change rewrites only its own shard; unrelated
shards keep their immutable file_ids. Small collections stay a single
file — exactly the "collection as a small text file" model.

## Cross-instance coordination

The per-collection **rev** (the highest Telegram message_id of that
collection's files — message_ids are strictly increasing per chat) is the
write-and-replace ordering token:

- writers reconcile by rev before every flush (merge-first, never
  clobber);
- readers re-check the pin cheaply (the dashboard polls `/api/v8/poll`
  with ETag/304 every ~2.5s — 304 while nothing changed, 200 the moment
  ANY interface changes the account);
- deleted collections disappear from the index; other instances mirror
  the drop on their next reconcile (resurrection guard).

## One engine, two interfaces

The Telegram bot (`/api/v8/telegram` webhook) and the website run the SAME
engine functions (`setKey` / `getKey` / `deleteKey` / `listKeys` … on the
same `V8FusionEngine` instances):

- `/set` in Telegram is durable exactly like a dashboard write;
- changes made through Telegram appear on the website immediately (same
  engine + the change-feed);
- changes made on the website appear in Telegram immediately.

Bind a chat with `/auth <API key>`; commands re-authenticate on every
invocation (scopes/revocation apply). See `scripts/set-telegram-webhook.mjs`.

## Realtime

The dashboard polls `GET /api/v8/poll` with `If-None-Match`:

- 304 (empty body) while the account's durable rev is unchanged — an
  idle tab costs a few hundred bytes per tick;
- 200 the moment anything changes — queries invalidate and refetch.

No socket.io sidecar is required; the mini-service remains an optional
push accelerator for self-hosted deployments. This is what replaced the
"Realtime degraded — mini-service not responding" state.

## Migration (zero data loss)

V4 / V6 / V7 accounts migrate to the Fusion layout on their **first
write** (the same lazy pattern V6→V7 used):

1. the account's full local state is drained (legacy V7 engine full scan
   ∪ store records ∪ manifest records);
2. the collection files + core doc are uploaded and the format-8 entry
   is pinned;
3. only after the pin is verified does the engine swap happen;
4. legacy documents stay in the chat as a **rollback backup** (the
   superseded V7 sync doc is quietly deleted).

Legacy read paths (V4/V6/V7) remain intact — un-migrated accounts keep
working; every account migrates on its next write.

## Performance model

Engineering targets (not guarantees independent of Telegram's own
latency):

| Operation | Target |
|---|---|
| Small key read (warm) | microseconds (in-memory) |
| Small key write | one document upload + one pin edit (~0.5–1.5s) |
| Key update / delete | same as write |
| Collection metadata | instant (pinned index, cached) |
| Small collection read | one small file download (near-instant) |
| Medium datasets | under 1s |
| Very large datasets | 1–3s (shard-scoped rewrites / streamed scans) |

Writes within a debounce window coalesce: N writes to one collection in
a burst = ONE file rewrite. A million-key collection never slows down a
small one (shard isolation + LRU materialization budget).

## Environment knobs

| Knob | Default | Meaning |
|---|---|---|
| `V8_SHARD_TARGET_BYTES` | 524288 | raw bytes per shard file |
| `V8_MAX_SHARDS` | 64 | max shards per collection |
| `V8_MATERIALIZE_BUDGET_BYTES` | 50331648 | in-memory entries budget per account engine |
| `TELEGRAM_WEBHOOK_SECRET` | unset | webhook shared secret (recommended) |

## Admin credential recovery

Admin access comes from environment variables, never seeded defaults:

- `BOOTSTRAP_ADMIN_KEY` — set it to any `onyxbase_<random>` value in your
  deployment env (Vercel → Project → Settings → Environment Variables),
  redeploy, then sign in on the login screen with **Sign in → API key**
  using that key.
- `ADMIN_API_KEYS` — comma-separated `kv_live_*` keys that should also
  carry admin rights.

The bootstrap key is the recovery path when admin credentials are lost.
