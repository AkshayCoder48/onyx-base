/**
 * OnyxBase unified API registry — the ONE source of truth for the flat
 * /api/* surface. /llms.txt, /llms-full.txt, /openapi.json and the /docs
 * page all generate from this array, so documentation can never drift
 * from the implemented routes (PRD §6: "must stay synchronized").
 */

export interface EndpointDoc {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD'
  path: string
  summary: string
  /** Auth requirement: 'credential' = API key OR share token. */
  auth: 'none' | 'credential'
  /** Minimum permission the credential must carry. */
  permission?: 'read' | 'write' | 'delete'
  /** Request body / query params with one-line descriptions. */
  params?: Array<{ name: string; description: string; required?: boolean }>
  /** Compact response description (docs show full examples per group). */
  response: string
  example?: string
}

export const UNIFIED_ENDPOINTS: EndpointDoc[] = [
  // ── discovery & health ────────────────────────────────────────────────
  { method: 'GET', path: '/api/info', summary: 'API discovery document: capabilities, endpoints, auth, limits.', auth: 'none', response: '{ success, data: { apiBaseUrl, auth, capabilities, endpoints, limits, docs } }' },
  { method: 'GET', path: '/api/health', summary: 'Health + readiness of every subsystem.', auth: 'none', response: 'component statuses (api/database/telegram/realtime)' },
  // ── spaces ────────────────────────────────────────────────────────────
  { method: 'GET', path: '/api/spaces', summary: 'List spaces (collections grouped by space prefix) with record counts.', auth: 'credential', permission: 'read', params: [{ name: 'flat', description: '1 = list every collection instead of grouping' }], response: '{ spaces: [{ id, name, collections, records, description }] }' },
  { method: 'POST', path: '/api/spaces', summary: 'Create a space { name, description? } — visible in the dashboard immediately.', auth: 'credential', permission: 'write', params: [{ name: 'name', description: '1-64 chars [a-zA-Z0-9_-]', required: true }, { name: 'description', description: 'optional' }], response: '{ id, name, description, durable }' },
  { method: 'GET', path: '/api/spaces/{spaceId}', summary: 'One space: descriptor + its collections + counts.', auth: 'credential', permission: 'read', response: '{ id, description, collections[], collectionCount, recordCount }' },
  { method: 'PATCH', path: '/api/spaces/{spaceId}', summary: 'Update the space descriptor { description? }.', auth: 'credential', permission: 'write', response: '{ id, description, updatedAt }' },
  { method: 'DELETE', path: '/api/spaces/{spaceId}', summary: 'Delete the space (?purge=1 also deletes its collections+records).', auth: 'credential', permission: 'delete', response: '{ deleted, purged, collectionsRemoved, recordsDeleted }' },
  // ── collections ──────────────────────────────────────────────────────
  { method: 'GET', path: '/api/collections', summary: 'List collections with record counts (system ones flagged).', auth: 'credential', permission: 'read', response: '{ collections: [{ name, records, createdAt, isSystem }], count, totalRecords }' },
  { method: 'POST', path: '/api/collections', summary: 'Create a collection { name } (idempotent; shows in the dashboard at once).', auth: 'credential', permission: 'write', response: '{ name, created, existed }' },
  { method: 'GET', path: '/api/collections/{name}', summary: 'Collection info + paginated key list (?limit=&offset=&prefix=).', auth: 'credential', permission: 'read', response: '{ name, records, items[], count, limit, offset }' },
  { method: 'PATCH', path: '/api/collections/{name}', summary: 'Rename a collection { name: new } — records re-keyed.', auth: 'credential', permission: 'write', response: '{ renamed, from, to, moved }' },
  { method: 'DELETE', path: '/api/collections/{name}', summary: 'Delete the collection + its records (durability-gated).', auth: 'credential', permission: 'delete', response: '{ deleted, recordsDeleted, durable }' },
  // ── keys ──────────────────────────────────────────────────────────────
  { method: 'POST', path: '/api/keys', summary: 'Set (upsert) a key. mode: set|add|update|upsert. TTL + tags supported.', auth: 'credential', permission: 'write', params: [{ name: 'key', description: 'the key to set', required: true }, { name: 'value', description: 'any JSON', required: true }, { name: 'collection', description: 'default "default"' }, { name: 'mode', description: 'set|add|update|upsert' }, { name: 'ttlMinutes', description: 'expiry' }, { name: 'tags', description: 'searchable tags' }], response: '201 { key, value, valueType, updatedAt, durable, created }' },
  { method: 'GET', path: '/api/keys', summary: 'List keys with values (?collection=&prefix=&limit=&offset=).', auth: 'credential', permission: 'read', response: '{ items[], count, limit, offset }' },
  { method: 'GET', path: '/api/keys/{key}', summary: 'Read one key (value + metadata; expired reads as 404).', auth: 'credential', permission: 'read', params: [{ name: 'collection', description: 'query param' }], response: '{ key, value, valueType, expiresAt, tags }' },
  { method: 'HEAD', path: '/api/keys/{key}', summary: 'Existence check (204 = exists, 404 = missing).', auth: 'credential', permission: 'read', response: 'empty body; X-Key-Exists header' },
  { method: 'PUT', path: '/api/keys/{key}', summary: 'Full replace { value, ttlMinutes?, tags? }.', auth: 'credential', permission: 'write', response: '{ key, value, updatedAt, durable }' },
  { method: 'PATCH', path: '/api/keys/{key}', summary: 'Partial update: { merge: {…} } shallow-merges or { setPath, value } sets a deep path.', auth: 'credential', permission: 'write', response: '{ key, value, patched }' },
  { method: 'DELETE', path: '/api/keys/{key}', summary: 'Delete the key (durable in Telegram).', auth: 'credential', permission: 'delete', response: '{ deleted, durable }' },
  { method: 'POST', path: '/api/keys/mget', summary: 'Bulk retrieve { keys: [...], collection? } (max 100).', auth: 'credential', permission: 'read', response: '{ items: [{ key, found, value? }], found, missing }' },
  { method: 'POST', path: '/api/keys/bulk', summary: 'Bulk set { entries: [{ key, value, collection? }] } (max 100, per-entry results).', auth: 'credential', permission: 'write', response: '201 { results[], applied, failed, durable }' },
  // ── atomic / batch / query / search ───────────────────────────────────
  { method: 'POST', path: '/api/atomic', summary: 'Atomic ops: incr|decr|cas|upsert|delete-if — no partial updates ever.', auth: 'credential', permission: 'write', params: [{ name: 'op', description: 'incr|decr|cas|upsert|delete-if', required: true }, { name: 'key', description: 'target key', required: true }, { name: 'by', description: 'incr/decr step (default 1)' }, { name: 'expected', description: 'cas: current value to match (null matches missing)' }, { name: 'value', description: 'cas/upsert: new value' }], response: '{ swapped?/value, previous, durable }' },
  { method: 'POST', path: '/api/batch', summary: 'Batch engine { operations: [{ type: set|del, key, value?, collection? }], atomic? } — max 100 ops, per-op results.', auth: 'credential', permission: 'write', response: '201 { applied, requested, errors[], durable }' },
  { method: 'POST', path: '/api/query', summary: 'Query a collection: { where: { field: value | {$gt,$gte,$lt,$lte,$ne,$in} }, orderBy: ±field, limit, offset, fields, prefix } — equality filters, sort, paginate. Deliberately NOT SQL.', auth: 'credential', permission: 'read', response: '{ items[], total, matched, limit, offset }' },
  { method: 'GET', path: '/api/search', summary: 'Full search ?q=&tag=&collection=&limit= — matches key names, JSON contents, tags.', auth: 'credential', permission: 'read', response: '{ results[], count }' },
  // ── files ─────────────────────────────────────────────────────────────
  { method: 'GET', path: '/api/files', summary: 'List files (metadata + download URLs) ?bucket= filter.', auth: 'credential', permission: 'read', response: '{ files[], count, totalBytes, maxFileUploadBytes }' },
  { method: 'POST', path: '/api/files', summary: 'Upload a file (multipart `file` + optional label/bucket/public). Streams to durable Telegram storage.', auth: 'credential', permission: 'write', response: '201 { file: { id, fileName, mimeType, size, url } }' },
  { method: 'GET', path: '/api/files/{fileId}', summary: 'File metadata — or the BYTES with ?download=1 (streamed; ?as=attachment forces download).', auth: 'credential', permission: 'read', response: 'JSON metadata or the raw file stream' },
  { method: 'HEAD', path: '/api/files/{fileId}', summary: 'Existence + size headers (204/404).', auth: 'credential', permission: 'read', response: 'X-File-Name/Size/Type headers' },
  { method: 'DELETE', path: '/api/files/{fileId}', summary: 'Permanent delete (DB + Telegram document), durability-gated.', auth: 'credential', permission: 'delete', response: '{ deleted, durable }' },
  // ── tokens & apikeys ──────────────────────────────────────────────────
  { method: 'GET', path: '/api/tokens', summary: 'List share tokens (masked — prefix only, never the secret).', auth: 'credential', permission: 'read', response: '{ tokens: [{ id, prefix, scope, permissions, status }] }' },
  { method: 'POST', path: '/api/tokens', summary: 'Mint a share token { scope: key|collection|account, collection?, key?, permissions: { read, write } | mode, label?, ttlMinutes?, rateLimitPerMin?, ipAllowlist? }. Secret shown ONCE.', auth: 'credential', permission: 'write', response: '201 { id, token (ONE-TIME), scope, permissions, expiresAt }' },
  { method: 'GET', path: '/api/tokens/{id}', summary: 'One token\u2019s metadata (secret never shown again).', auth: 'credential', permission: 'read', response: '{ id, prefix, scope, permissions, status, useCount }' },
  { method: 'PATCH', path: '/api/tokens/{id}', summary: 'Rotate { rotate: true } (new secret once) or update { label?, ttlMinutes? }.', auth: 'credential', permission: 'write', response: '{ rotated?, token? | updated }' },
  { method: 'DELETE', path: '/api/tokens/{id}', summary: 'Revoke instantly — the token stops working everywhere.', auth: 'credential', permission: 'delete', response: '{ revoked, revokedAt }' },
  { method: 'GET', path: '/api/apikeys', summary: 'List your API keys (masked, scopes, last-used).', auth: 'credential', permission: 'read', response: '{ keys: [{ id, name, maskedKey, scopes, lastUsedAt }] }' },
  { method: 'POST', path: '/api/apikeys', summary: 'Create an API key { name, scopes?: [read,write,delete,files,tables,collections,export], expiresAt?, collectionAllowList?, rateLimitPerMin? }. Secret shown ONCE.', auth: 'credential', permission: 'write', response: '201 { id, name, key (ONE-TIME), scopes }' },
  { method: 'GET', path: '/api/apikeys/{id}', summary: 'One key\u2019s metadata.', auth: 'credential', permission: 'read', response: '{ id, name, maskedKey, scopes, revoked }' },
  { method: 'PATCH', path: '/api/apikeys/{id}', summary: 'Update { scopes?, expiresAt?, collectionAllowList?, rateLimitPerMin? }.', auth: 'credential', permission: 'write', response: '{ id, scopes, updated }' },
  { method: 'DELETE', path: '/api/apikeys/{id}', summary: 'Revoke the key instantly.', auth: 'credential', permission: 'delete', response: '{ revoked, revokedAt }' },
  // ── cache / counters / appconfig ─────────────────────────────────────
  { method: 'GET', path: '/api/cache', summary: 'List cache namespaces + entry counts.', auth: 'credential', permission: 'read', response: '{ caches: [{ name, entries }], total }' },
  { method: 'PUT', path: '/api/cache', summary: 'Set a cache entry { name, key, value, ttlSeconds? } (default TTL 1h).', auth: 'credential', permission: 'write', response: '201 { set, expiresAt }' },
  { method: 'DELETE', path: '/api/cache', summary: 'Evict ?name=&key=.', auth: 'credential', permission: 'delete', response: '{ evicted }' },
  { method: 'GET', path: '/api/cache/{name}/{ckey}', summary: 'Cache read (miss/expired → 404 CACHE_MISS).', auth: 'credential', permission: 'read', response: '{ cache, key, value, expiresAt }' },
  { method: 'PUT', path: '/api/cache/{name}/{ckey}', summary: 'Cache set (body { value, ttlSeconds? }).', auth: 'credential', permission: 'write', response: '201 { set, expiresAt }' },
  { method: 'DELETE', path: '/api/cache/{name}/{ckey}', summary: 'Cache evict.', auth: 'credential', permission: 'delete', response: '{ evicted }' },
  { method: 'POST', path: '/api/cache/increment', summary: 'Atomic cache counter { name, key, by? } (negative decrements).', auth: 'credential', permission: 'write', response: '{ previous, value }' },
  { method: 'POST', path: '/api/counters', summary: 'Hit a counter { name, event?, by? } — event tallies per-name breakdowns. Build free analytics.', auth: 'credential', permission: 'write', response: '201 { total, events }' },
  { method: 'GET', path: '/api/counters', summary: 'List all counters with totals + event breakdowns.', auth: 'credential', permission: 'read', response: '{ counters[], grandTotal }' },
  { method: 'GET', path: '/api/counters/{name}', summary: 'Read one counter (0 when unset).', auth: 'credential', permission: 'read', response: '{ name, total, events }' },
  { method: 'DELETE', path: '/api/counters/{name}', summary: 'Reset a counter.', auth: 'credential', permission: 'delete', response: '{ reset, existed }' },
  { method: 'GET', path: '/api/appconfig', summary: 'List app-config entries (feature flags, settings).', auth: 'credential', permission: 'read', response: '{ entries: [{ key, value, updatedAt }] }' },
  { method: 'POST', path: '/api/appconfig', summary: 'Set a config entry { key, value, description? } (upsert, versioned).', auth: 'credential', permission: 'write', response: '201 { key, value, updatedAt }' },
  { method: 'GET', path: '/api/appconfig/{key}', summary: 'Read one config entry.', auth: 'credential', permission: 'read', response: '{ key, value, description }' },
  { method: 'PUT', path: '/api/appconfig/{key}', summary: 'Set/replace one config entry { value, description? }.', auth: 'credential', permission: 'write', response: '201 { key, value }' },
  { method: 'DELETE', path: '/api/appconfig/{key}', summary: 'Remove a config entry.', auth: 'credential', permission: 'delete', response: '{ deleted }' },
  // ── stats / events / webhooks ────────────────────────────────────────
  { method: 'GET', path: '/api/stats', summary: 'Database + storage statistics: records, collections, spaces, files, bytes, tokens, 7-day activity.', auth: 'credential', permission: 'read', response: '{ records, collections, files, bytes, activity }' },
  { method: 'GET', path: '/api/events', summary: 'Realtime change-feed (SSE): `change` events whenever ANYTHING in the account changes (API, dashboard, or bot).', auth: 'credential', permission: 'read', response: 'text/event-stream' },
  { method: 'GET', path: '/api/webhooks', summary: 'List webhooks + recent deliveries (?deliveries=50).', auth: 'credential', permission: 'read', response: '{ webhooks[], availableEvents }' },
  { method: 'POST', path: '/api/webhooks', summary: 'Create { url, events?, secret?, active? } — HMAC-SHA256 signed deliveries + retries. Secret shown ONCE.', auth: 'credential', permission: 'write', response: '201 { id, url, events, secret (ONE-TIME) }' },
  { method: 'GET', path: '/api/webhooks/{id}', summary: 'One webhook + its deliveries.', auth: 'credential', permission: 'read', response: '{ id, url, events, deliveries[] }' },
  { method: 'PATCH', path: '/api/webhooks/{id}', summary: 'Update { url?, events?, active? }.', auth: 'credential', permission: 'write', response: '{ updated }' },
  { method: 'POST', path: '/api/webhooks/{id}', summary: 'Fire a test delivery.', auth: 'credential', permission: 'write', response: '{ test }' },
  { method: 'DELETE', path: '/api/webhooks/{id}', summary: 'Delete the webhook.', auth: 'credential', permission: 'delete', response: '{ deleted }' },
]

/** Extra API groups that live in the same flat namespace but are documented separately (AI + Recall + Fusion tools). */
export const EXTRA_GROUPS: Array<{ title: string; blurb: string; endpoints: string[] }> = [
  {
    title: 'AI Gateway (OpenAI-compatible)',
    blurb: 'Free multi-provider AI. Anonymous works; OpenAI SDK points straight at it.',
    endpoints: [
      'GET  /api/ai/v1/models — fleet + provider catalog',
      'POST /api/ai/v1/chat/completions — chat, streaming, tools',
      'POST /api/ai/v1/images/generations — image generation (gpt-image-2, nano-banana-2, flux-2-flex)',
      'GET  /api/ai/v1/providers — provider directory + health',
      'GET  /api/ai/v1/status — per-model health snapshot',
    ],
  },
  {
    title: 'Knowledge Base (Recall)',
    blurb: 'AI-searchable knowledge spaces. Works with API keys AND read-scoped share tokens.',
    endpoints: [
      'GET|POST   /api/recall/spaces — list / create knowledge spaces',
      'GET|POST|DELETE /api/recall/documents — list / ingest / delete',
      'POST       /api/recall/search — retrieval with full citation metadata',
      'GET|POST /api/fusion/recall/spaces — management surface (create with chunkSize, searchMode, …)',
      'GET|POST /api/fusion/recall/documents — ingest text | url | stored file',
      'GET|POST /api/fusion/recall/search — search with mode=keyword|hybrid',
    ],
  },
  {
    title: 'Fusion tools (one-off REST routes)',
    blurb: 'The full toolbox as APIs: fetch, alchemy, sweep, inspector, compress, transfer, host, chronicle, share links, recycle, expiry, scout, diff, slice, snapshot, paste, clipboard, vault. See /llms-full.txt for the complete table.',
    endpoints: [
      'POST /api/fusion/fetch — import a remote file (SSRF-guarded)',
      'POST /api/fusion/compress — ZIP create / list / extract',
      'GET  /api/fusion/inbox — universal incoming-file feed',
      'GET|POST /api/fusion/scout — unified search over keys+files+snippets+knowledge',
      'GET|POST|PUT|DELETE /api/fusion/vault — AES-256-GCM secrets',
    ],
  },
]

export function llmsTxtEndpointLines(): string[] {
  return UNIFIED_ENDPOINTS.map((e) => `${e.method.padEnd(6)} ${e.path.padEnd(34)} ${e.summary}`)
}
