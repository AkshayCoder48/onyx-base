# V8 Fusion — the OnyxBase feature architecture

**One platform. One storage system. Two interfaces.** V8 Fusion is *the
architecture of OnyxBase*, not a separate app: every Fusion feature lives in
this repository, stores its data as records in the same V8 Fusion engine
(Telegram-backed collections-as-text-files) the website, REST API and
Telegram bot already use, is guarded by the same auth (account keys + share
tokens), and is served through the same Next.js route handlers. No second
backend, no microservices, no paid dependencies.

```
src/lib/fusion/         ← feature logic (thin layers over the record engine)
src/app/api/fusion/*    ← dashboard dispatch routes (tools / storage / security)
src/app/api/recall/*    ← the public AI-agent retrieval API (share-token auth)
src/app/api/ai/v1/*     ← OpenAI-compatible AI gateway (FreeAIXYZ port)
src/lib/ai/             ← providers + gateway + fleet (91 models, 26 upstreams)
src/app/share/f/[token] ← public share-link file serving
```

## The feature registry

Every feature has one standalone name, used consistently in the website,
APIs, docs and the Telegram interface:

| Feature | Name | Where it lives |
| --- | --- | --- |
| Universal file inbox | **Inbox** | `fusion/files.ts` → `POST /api/fusion/storage {feature:'inbox'}` |
| URL importing | **Fetch** | `fusion/ssrf.ts` + `files.ts` (SSRF-guarded import + history) |
| File transformation | **Alchemy** | `fusion/tools.ts` (text-extract, json-format, checksum; image resize refused honestly — no native codec bundled) |
| Version management | **Chronicle** | `fusion/tools.ts` (append-only version chains; atomic restore) |
| Sharing | **Share** | `fusion/share.ts` + `/share/f/[token]` (password, expiry, download caps, preview-only) |
| Duplicate detection | **Sweep** | `fusion/tools.ts` (SHA-256 content hashing; never auto-deletes) |
| File preview | **Lens** | the existing `/f/[id]` proxy with Range/ETag + the `inbox`/`lens` views |
| Static asset hosting | **Host** | `fusion/files.ts` `__host__` collection (safe-MIME gate, cache-control, CORS) |
| Backup management | **Archive** | existing `db-features.ts` backups (kept as-is) |
| Advanced search | **Scout** | `fusion/files.ts` (keys + files + snippets + knowledge, filters, history) |
| Secure configuration | **Vault** | `fusion/vault.ts` (AES-256-GCM sealed, masked lists) |
| Text and code sharing | **Paste** | `fusion/paste.ts` (64 KB cap, language tags, optional TTL) |
| Copy utilities | **Clipboard** | `POST /api/fusion/tools {feature:'clipboard'}` (refs for files/keys/pastes) |
| File inspection | **Inspector** | `fusion/tools.ts` (capped reads + JSON/CSV/XML/YAML validation) |
| Compression | **Compress** | `fusion/zip.ts` (pure-TS ZIP create/extract, bomb + traversal guards) |
| Collection snapshots | **Snapshot** | `fusion/tools.ts` (content-hash verified, atomic restore) |
| Version comparison | **Diff** | `fusion/jsonpath.ts` (LCS line diff + deep JSON diff) |
| Automatic expiration | **Expiry** | record TTL (existing) + `fusion/tools.ts` file-expiry registry, enforced at read-time |
| Internal movement | **Transfer** | `fusion/tools.ts` (bucket moves — metadata only, internal) |
| Deleted items | **Recycle** | `fusion/recycle.ts` (soft-delete, retention, purge destroys Telegram docs) |
| AI knowledge base | **Recall** | `fusion/recall.ts` + `/api/recall/*` (spaces, docs, chunks, hybrid search) |
| Partial key operations | **Slice** | `fusion/slice.ts` (text ranges + JSONPath subset read/edit, 409 on conflict) |

## Recall — the retrieval API

`POST /api/recall/search` with a Bearer account key or an `X-Share-Token`
(read-scoped). Response fields: `document_id`, `filename`, `content`,
`score`, `page` (only when the source had pages — never fabricated),
`heading`, `chunk_id`. Spaces for external agents should use a read-only
share token scoped to the account: the agent can retrieve knowledge but
never touch another account or write.

Search modes per space: `keyword` (BM25-lite, always available, zero AI
dependency) and `hybrid` (keyword + a local 128-dim hashing embedding
cosine — no paid embedding API). The UI reports the active mode honestly.

## AI & Intelligence

The FreeAIXYZ infrastructure is ported natively into `src/lib/ai/` (not
embedded as an external site): 26 provider adapters, the model registry,
the gateway (health, retry, failover, streaming, metrics), the Onyx fleet
(onyx-* ids), and the tool registry (calculator, time, web_search —
web_search executes only when `ZAI_BASE_URL`/`ZAI_API_KEY` are set, else
reports "not configured" instead of faking).

- `GET  /api/ai/v1/models` — fleet listing with capabilities (`?all=true` debug)
- `POST /api/ai/v1/chat/completions` — streaming + non-streaming, tools, sampling
- `GET  /api/ai/v1/providers` — provider directory (third-party identity kept visible)
- `GET  /api/ai/v1/status` — per-provider/per-model health (in-memory, cheap)

Auth: anonymous allowed (upstreams are keyless + free); account keys
accepted for usage tracking; a present-but-invalid key is rejected 401.

## System collections added

`__share_links__`, `__recycle__`, `__snapshots__`, `__file_versions__`,
`__vault__`, `__paste__`, `__expiry__`, `__transfer__`, `__recall_spaces__`,
`__recall_docs__`, `__recall_chunks__`, `__sweep__`, `__compress__`,
`__alchemy__`, `__search_history__`, `__host__` — all registered as system
collections (never versioned, never webhook-fired).

## Honest limitations (by design)

- No OCR — scanned PDFs report "no text layer" instead of pretending.
- Alchemy refuses raster resize/compress (no native image codec bundled).
- Benchmarks/latency numbers shown are actually measured on the instance,
  never fabricated.
- Provider availability comes from real health checks; delisted models are
  hidden from the default listing.
