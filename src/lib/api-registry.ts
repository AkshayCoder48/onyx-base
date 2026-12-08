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
  { method: 'GET', path: '/api/realtime', summary: 'Realtime subscriptions (SSE) with filters ?collection=&key=&watch=k1,k2 — key changes, document create/update/delete as `change` events (PRD Realtime).', auth: 'credential', permission: 'read', response: 'text/event-stream (hello, change, keep-alive)' },
  // ── vault / cdn / chronicle ──────────────────────────────────────────────
  { method: 'GET', path: '/api/vault', summary: 'List sealed secrets (masked — names/groups/versions only, never values) ?group=.', auth: 'credential', permission: 'read', response: '{ secrets: [{ name, group, valueLength, updatedAt }] }' },
  { method: 'GET', path: '/api/vault', summary: 'Reveal one decrypted secret ?reveal=<name> (authorized API request only; never in lists/logs).', auth: 'credential', permission: 'read', params: [{ name: 'reveal', description: 'secret name to decrypt', required: true }], response: '{ name, value }' },
  { method: 'POST', path: '/api/vault', summary: 'Seal a secret { name, value, group? } — AES-256-GCM encrypted at rest, per-app groups.', auth: 'credential', permission: 'write', response: '201 { secret }' },
  { method: 'PUT', path: '/api/vault', summary: 'Rotate a secret { name, value, newName?, newGroup? } — new value resealed, old value gone.', auth: 'credential', permission: 'write', response: '{ secret, rotated }' },
  { method: 'DELETE', path: '/api/vault', summary: 'Delete a secret ?name=.', auth: 'credential', permission: 'delete', response: '{ deleted }' },
  { method: 'GET', path: '/api/cdn', summary: 'List deliverable files with publicUrl + content-type + delivery metadata (PRD CDN).', auth: 'credential', permission: 'read', response: '{ files[], count, totalBytes }' },
  { method: 'GET', path: '/api/cdn/{fileId}', summary: 'Delivery info for one file: URLs, contentType, HTTP cache headers.', auth: 'credential', permission: 'read', response: '{ file, publicUrl, cacheHeaders }' },
  { method: 'GET', path: '/api/cdn/{fileId}/signed', summary: 'Mint a SIGNED time-limited download URL (?ttlMinutes=, default 55) — works for private files too.', auth: 'credential', permission: 'read', response: '{ signedUrl, expiresAt }' },
  { method: 'GET', path: '/api/cdn/{fileId}/stats', summary: 'Download counts + delivery metadata for one file.', auth: 'credential', permission: 'read', response: '{ downloads, size, cacheHeaders }' },
  { method: 'GET', path: '/api/chronicle', summary: 'Database activity history: every key set/delete, file upload, collection change, API read — paginated (?limit=&offset=&action=&since=).', auth: 'credential', permission: 'read', response: '{ events[], count }' },
  { method: 'GET', path: '/api/chronicle', summary: 'Activity overview ?stats=1 — per-action counts.', auth: 'credential', permission: 'read', params: [{ name: 'stats', description: '1 = per-action counts', required: true }], response: '{ total, byAction[] }' },
  { method: 'GET', path: '/api/chronicle/keys/{key}', summary: 'Full mutation trail for ONE key (inspect).', auth: 'credential', permission: 'read', response: '{ key, events[] }' },
  // ── relations / indexes ────────────────────────────────────────────────
  { method: 'PUT', path: '/api/relations/{collection}/{docId}', summary: 'Set the reference list { targets: [{ collection, id }] } — link documents across collections (PRD Relations).', auth: 'credential', permission: 'write', response: '201 { targets, count }' },
  { method: 'POST', path: '/api/relations/{collection}/{docId}', summary: 'Append one reference { target: { collection, id } }.', auth: 'credential', permission: 'write', response: '201 { targets, added }' },
  { method: 'GET', path: '/api/relations/{collection}/{docId}', summary: 'Read a document\u2019s references.', auth: 'credential', permission: 'read', response: '{ targets[], count }' },
  { method: 'GET', path: '/api/relations/{collection}/{docId}/resolve', summary: 'Hydrate the referenced documents (basic relational join).', auth: 'credential', permission: 'read', response: '{ documents: [{ collection, id, found, value }] }' },
  { method: 'DELETE', path: '/api/relations/{collection}/{docId}', summary: 'Remove one reference ?target=<col>/<id> (or the whole link without target).', auth: 'credential', permission: 'delete', response: '{ deleted, remaining }' },
  { method: 'POST', path: '/api/relations/query', summary: 'Reverse lookup { collection, id } → every document referencing it.', auth: 'credential', permission: 'read', response: '{ referencedBy[], count }' },
  { method: 'GET', path: '/api/indexes', summary: 'List field indexes + entry counts.', auth: 'credential', permission: 'read', response: '{ indexes: [{ collection, field, unique, entries }], count }' },
  { method: 'POST', path: '/api/indexes', summary: 'Create an index { collection, field, unique? } — scans existing docs, builds the lookup map; unique + collisions → 409.', auth: 'credential', permission: 'write', response: '201 { index, documents, distinctValues }' },
  { method: 'DELETE', path: '/api/indexes', summary: 'Drop an index ?collection=&field= (map removed).', auth: 'credential', permission: 'delete', response: '{ deleted, mapEntriesRemoved }' },
  { method: 'GET', path: '/api/indexes/{collection}/{field}/lookup', summary: 'Direct index hit ?value= → document ids (fast path).', auth: 'credential', permission: 'read', response: '{ ids, count }' },
  // ── snapshots / backup / namespaces / transactions ────────────────────
  { method: 'GET', path: '/api/snapshots', summary: 'List snapshots (label, createdAt, collection + document counts).', auth: 'credential', permission: 'read', response: '{ snapshots[], count }' },
  { method: 'POST', path: '/api/snapshots', summary: 'Create a manual snapshot { label?, collections? } — a full export pinned as one durable record.', auth: 'credential', permission: 'write', response: '201 { snapshot: { id, documents } }' },
  { method: 'GET', path: '/api/snapshots/{id}', summary: 'Snapshot metadata: collections, documents, bytes.', auth: 'credential', permission: 'read', response: '{ id, label, collections[], documents }' },
  { method: 'GET', path: '/api/snapshots/{id}/download', summary: 'The snapshot JSON itself (feed it to /api/backup/import).', auth: 'credential', permission: 'read', response: '{ snapshot: { collections: { name: { key: value } } } }' },
  { method: 'POST', path: '/api/snapshots/{id}/restore', summary: 'Restore: re-import every collection from the snapshot (upsert mode).', auth: 'credential', permission: 'write', response: '{ restored, imported, durable }' },
  { method: 'DELETE', path: '/api/snapshots/{id}', summary: 'Delete the snapshot.', auth: 'credential', permission: 'delete', response: '{ deleted }' },
  { method: 'GET', path: '/api/backup/export', summary: 'Full database export (?collection= for one collection) — flat "<collection>.<key>" map.', auth: 'credential', permission: 'read', response: '{ data: { "<collection>.<key>": value } }' },
  { method: 'POST', path: '/api/backup/import', summary: 'Import database data { data } (the export shape; ≤1000 records/call; upsert).', auth: 'credential', permission: 'write', response: '201 { imported, durable }' },
  { method: 'GET', path: '/api/namespaces', summary: 'List namespaces (= spaces — the app-isolation unit) with record counts.', auth: 'credential', permission: 'read', response: '{ namespaces[], count }' },
  { method: 'POST', path: '/api/namespaces', summary: 'Create a namespace { name, description? }.', auth: 'credential', permission: 'write', response: '201 { namespace }' },
  { method: 'GET', path: '/api/namespaces/{name}', summary: 'One namespace: collections + counts.', auth: 'credential', permission: 'read', response: '{ namespace, collections[], records }' },
  { method: 'POST', path: '/api/namespaces/{name}/transfer', summary: 'Move a collection into this namespace { collection } — records re-keyed.', auth: 'credential', permission: 'write', response: '{ transferred, moved }' },
  { method: 'DELETE', path: '/api/namespaces/{name}', summary: 'Delete the namespace (?purge=1 drops data).', auth: 'credential', permission: 'delete', response: '{ deleted, purged }' },
  { method: 'GET', path: '/api/transactions', summary: 'Transaction capability note: modes, op types, guarantees.', auth: 'credential', permission: 'read', response: '{ transaction }' },
  { method: 'POST', path: '/api/transactions', summary: 'Run a transaction { operations: [{ type: set|del, key, value?, collection? }], mode? } — atomic (default) validates everything before applying anything; one merged manifest pin commits.', auth: 'credential', permission: 'write', response: '{ committed, applied, failed, durable }' },
  { method: 'GET', path: '/api/cors', summary: 'List configured allowed origins (PRD CORS Manager).', auth: 'credential', permission: 'read', response: '{ origins[], count, notes }' },
  { method: 'PUT', path: '/api/cors', summary: 'Replace the origin allowlist { origins: [...] } (≤50).', auth: 'credential', permission: 'write', response: '{ origins }' },
  { method: 'POST', path: '/api/cors', summary: 'Allow one origin { origin } (https://host[:port]).', auth: 'credential', permission: 'write', response: '201 { added, origins }' },
  { method: 'DELETE', path: '/api/cors', summary: 'Disallow one origin ?origin=.', auth: 'credential', permission: 'delete', response: '{ removed, origins }' },
  // ── buckets (PRD §1) ───────────────────────────────────────────────────
  { method: 'GET', path: '/api/buckets', summary: 'List storage buckets with file counts + bytes (PRD §1 Buckets).', auth: 'credential', permission: 'read', response: '{ buckets: [{ name, access, files, totalBytes }], unbucketed, count }' },
  { method: 'POST', path: '/api/buckets', summary: 'Create a bucket { name, access? } (default public).', auth: 'credential', permission: 'write', response: '201 { bucket, existed }' },
  { method: 'GET', path: '/api/buckets/{name}', summary: 'One bucket + its files + the effective access rule.', auth: 'credential', permission: 'read', response: '{ bucket, files[], count, totalBytes, rule }' },
  { method: 'PATCH', path: '/api/buckets/{name}', summary: 'Update a bucket { access: public|private } — a private bucket forces its files private.', auth: 'credential', permission: 'write', response: '{ bucket, updated }' },
  { method: 'DELETE', path: '/api/buckets/{name}', summary: 'Delete the bucket (files keep existing, governed by their own isPublic).', auth: 'credential', permission: 'delete', response: '{ deleted }' },
  // ── errors / analytics (PRD §3) ──────────────────────────────────────
  { method: 'GET', path: '/api/errors', summary: 'Error Explorer: newest-first API error log (?limit=&offset=&code=&status=&since=&path=).', auth: 'credential', permission: 'read', response: '{ errors: [{ requestId, code, message, status, path, at }], count }' },
  { method: 'GET', path: '/api/errors', summary: 'Error stats ?stats=1 — counts by code / status / path.', auth: 'credential', permission: 'read', params: [{ name: 'stats', description: '1 = aggregated counts', required: true }], response: '{ total, byCode[], byStatus[], byPath[] }' },
  { method: 'GET', path: '/api/errors/{requestId}', summary: 'The full recorded error trail for ONE request ID (the same ID the client received).', auth: 'credential', permission: 'read', response: '{ requestId, errors[], count }' },
  { method: 'DELETE', path: '/api/errors', summary: 'Clear the error log (?before=<ISO> keeps newer entries).', auth: 'credential', permission: 'delete', response: '{ cleared, removed }' },
  { method: 'GET', path: '/api/analytics', summary: 'Usage Analytics over ?days= (≤30): requests (reads/writes/per-day), storage, bandwidth (download events + delivered bytes), errors + error rate.', auth: 'credential', permission: 'read', response: '{ requests, storage, bandwidth, errors }' },
  { method: 'GET', path: '/api/analytics', summary: 'Headline numbers only ?summary=1 (cheap dashboard tile).', auth: 'credential', permission: 'read', params: [{ name: 'summary', description: '1 = headline numbers only', required: true }], response: '{ requests, storageBytes, deliveredBytes, errors, errorRate }' },
  // ── access rules (PRD §4) ───────────────────────────────────────────
  { method: 'GET', path: '/api/access', summary: 'Every collection’s access rule (public/private; unlisted = private).', auth: 'credential', permission: 'read', response: '{ rules: [{ collection, access }], publicCount }' },
  { method: 'GET', path: '/api/access/{collection}', summary: 'One collection’s access rule.', auth: 'credential', permission: 'read', response: '{ collection, access, updatedAt }' },
  { method: 'PUT', path: '/api/access/{collection}', summary: 'Set a collection’s access { access: public|private }. Private (default) = owner credentials only; public = account-scoped read-only share tokens may read it.', auth: 'credential', permission: 'write', response: '{ collection, access, updated }' },
  { method: 'DELETE', path: '/api/access/{collection}', summary: 'Remove the rule — the collection returns to the private default.', auth: 'credential', permission: 'delete', response: '{ collection, access: private, reset }' },

  // ── kv / data / hooks alias families (PRD §8) ──────────────────────────
  { method: 'GET', path: '/api/kv', summary: 'KV alias of /api/keys — list keys (PRD §8 "/api/kv/*").', auth: 'credential', permission: 'read', response: 'same as /api/keys' },
  { method: 'POST', path: '/api/kv', summary: 'KV alias of /api/keys — set a key.', auth: 'credential', permission: 'write', response: 'same as /api/keys POST' },
  { method: 'GET', path: '/api/kv/{key}', summary: 'KV alias of /api/keys/{key} — read one key.', auth: 'credential', permission: 'read', response: 'same as /api/keys/{key}' },
  { method: 'PUT', path: '/api/kv/{key}', summary: 'KV alias of /api/keys/{key} — replace.', auth: 'credential', permission: 'write', response: 'same as /api/keys/{key} PUT' },
  { method: 'DELETE', path: '/api/kv/{key}', summary: 'KV alias of /api/keys/{key} — delete.', auth: 'credential', permission: 'delete', response: 'same as /api/keys/{key} DELETE' },
  { method: 'POST', path: '/api/kv/mget', summary: 'KV alias of /api/keys/mget — bulk retrieve.', auth: 'credential', permission: 'read', response: 'same as /api/keys/mget' },
  { method: 'POST', path: '/api/kv/bulk', summary: 'KV alias of /api/keys/bulk — bulk set.', auth: 'credential', permission: 'write', response: 'same as /api/keys/bulk' },
  { method: 'GET', path: '/api/data', summary: 'Data alias of /api/collections — list collections (PRD §8 "/api/data/*").', auth: 'credential', permission: 'read', response: 'same as /api/collections' },
  { method: 'POST', path: '/api/data', summary: 'Data alias — create a collection { name }, or POST /api/data/{collection} { key, value } to insert a document.', auth: 'credential', permission: 'write', response: 'same as underlying route' },
  { method: 'GET', path: '/api/data/{collection}', summary: 'Data alias of /api/collections/{name} — collection info + key list.', auth: 'credential', permission: 'read', response: 'same as /api/collections/{name}' },
  { method: 'POST', path: '/api/data/{collection}', summary: 'Insert a document { key, value } into the collection.', auth: 'credential', permission: 'write', response: '201 record view' },
  { method: 'PATCH', path: '/api/data/{collection}', summary: 'Rename the collection { name: new }.', auth: 'credential', permission: 'write', response: '{ renamed }' },
  { method: 'DELETE', path: '/api/data/{collection}', summary: 'Delete the collection + records.', auth: 'credential', permission: 'delete', response: '{ deleted }' },
  { method: 'GET', path: '/api/data/{collection}/{docId}', summary: 'Read one document (bound to the collection automatically).', auth: 'credential', permission: 'read', response: 'record view' },
  { method: 'PUT', path: '/api/data/{collection}/{docId}', summary: 'Replace one document { value }.', auth: 'credential', permission: 'write', response: 'record view' },
  { method: 'PATCH', path: '/api/data/{collection}/{docId}', summary: 'Patch one document { merge } / { setPath, value }.', auth: 'credential', permission: 'write', response: 'record view' },
  { method: 'DELETE', path: '/api/data/{collection}/{docId}', summary: 'Delete one document.', auth: 'credential', permission: 'delete', response: '{ deleted }' },
  { method: 'GET', path: '/api/hooks', summary: 'Hooks alias of /api/webhooks — list webhook registrations + deliveries (PRD §8 "/api/hooks/*").', auth: 'credential', permission: 'read', response: 'same as /api/webhooks' },
  { method: 'POST', path: '/api/hooks', summary: 'Hooks alias — create a webhook { url, events?, secret?, active? }.', auth: 'credential', permission: 'write', response: 'same as /api/webhooks POST' },
  { method: 'PATCH', path: '/api/hooks/{id}', summary: 'Hooks alias — update a webhook.', auth: 'credential', permission: 'write', response: 'same as /api/webhooks/{id} PATCH' },
  { method: 'DELETE', path: '/api/hooks/{id}', summary: 'Hooks alias — delete a webhook.', auth: 'credential', permission: 'delete', response: 'same as /api/webhooks/{id} DELETE' },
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
