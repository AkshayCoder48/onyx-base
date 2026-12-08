import { NextResponse } from 'next/server'

export const runtime = 'nodejs'

/**
 * GET /api/openapi.json
 *
 * Returns an OpenAPI 3.0 spec covering the /v1/* and /api/auth/* endpoints.
 * Used by /api/docs (Swagger UI) and any OpenAPI-compatible client.
 *
 * The spec is hand-written to stay in sync with the actual routes. Bearer
 * auth (kv_live_* or onyxbase_*) is declared as a security scheme.
 */

const SPEC = {
  openapi: '3.0.3',
  info: {
    title: 'Onyx Base API',
    version: '1.0.0',
    description:
      'Telegram-backed key-value & file store. A lightweight Supabase-style developer platform — an in-memory store is the fast local index, Telegram is the durable mirror. Bring a Bot Token + Chat ID (or use the built-in server-side bot) → get a key-value database AND a file store, plus a real-time dashboard, REST API, and a zero-dependency CLI.',
    contact: { name: 'Onyx Base', url: 'https://llmstxt.org' },
  },
  servers: [{ url: '/', description: 'Relative to deployment root' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'kv_live_<hex> | onyxbase_<hex>',
        description:
          'API key. Regular users use `kv_live_*`; admins use `onyxbase_*`. Pass as `Authorization: Bearer <key>`.',
      },
    },
    schemas: {
      Ok: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', example: true },
        },
        required: ['ok'],
      },
      Error: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', example: false },
          error: { type: 'string' },
        },
        required: ['ok', 'error'],
      },
      Record: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          value: {},
          valueType: { type: 'string', enum: ['string', 'number', 'boolean', 'object', 'array', 'null'] },
          collection: { type: 'string' },
          updatedAt: { type: 'string', format: 'date-time' },
          createdAt: { type: 'string', format: 'date-time' },
        },
        required: ['key', 'value', 'valueType', 'collection'],
      },
      User: {
        type: 'object',
        properties: {
          userId: { type: 'string', example: 'usr_8d72a' },
          name: { type: 'string', nullable: true },
          email: { type: 'string', nullable: true },
          plan: { type: 'string', enum: ['free', 'pro', 'team', 'unlimited'] },
          isAdmin: { type: 'boolean' },
          createdAt: { type: 'string', format: 'date-time' },
        },
        required: ['userId'],
      },
      ApiKey: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          key: { type: 'string', description: 'Masked — first 12 + last 4 chars.' },
          revoked: { type: 'boolean' },
          lastUsedAt: { type: 'string', format: 'date-time', nullable: true },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      Log: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          action: { type: 'string' },
          key: { type: 'string', nullable: true },
          detail: { type: 'string', nullable: true },
          source: { type: 'string' },
          ip: { type: 'string', nullable: true },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
    },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    // ─── Auth ──────────────────────────────────────────────────────────────
    '/api/auth/register': {
      post: {
        summary: 'Create a new developer account',
        description: 'Returns a `kv_live_*` API key. No auth required.',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  email: { type: 'string', format: 'email' },
                  source: { type: 'string', enum: ['web', 'cli'] },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Account created', content: { 'application/json': { schema: { $ref: '#/components/schemas/Ok' } } } },
          '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Sign in with email + password',
        security: [],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { email: { type: 'string' }, password: { type: 'string' } }, required: ['email', 'password'] } } } },
        responses: { '200': { description: 'OK' }, '401': { description: 'Invalid credentials' } },
      },
    },
    '/api/auth/verify': {
      post: {
        summary: 'Verify an API key is valid + non-revoked',
        security: [],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { apiKey: { type: 'string' } }, required: ['apiKey'] } } } },
        responses: { '200': { description: 'OK' }, '401': { description: 'Invalid or revoked' } },
      },
    },
    '/api/auth/whoami': {
      get: { summary: 'Verify the bearer key + show user', responses: { '200': { description: 'OK' }, '401': { description: 'Unauthorized' } } },
    },
    '/api/auth/recover': {
      post: { summary: 'Recover a lost key via email + password', security: [], responses: { '200': { description: 'OK' } } },
    },

    // ─── Key-Value REST ───────────────────────────────────────────────────
    '/v1/set': {
      post: {
        summary: 'Upsert a key/value (auto-typed)',
        description:
          'Optional Idempotency-Key header (also accepted as X-Idempotency-Key): /^[A-Za-z0-9._-]{8,128}$/. A retried request with the same key replays the stored response (Idempotent-Replayed: true) instead of writing again; a concurrent duplicate gets 409 retryable. In-memory, per-instance, 24h TTL.',
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: false,
            schema: { type: 'string', pattern: '^[A-Za-z0-9._-]{8,128}$' },
            description: 'Client-generated idempotency token. Same key + same user → replayed response, no duplicate write.',
          },
        ],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { key: { type: 'string' }, value: {}, collection: { type: 'string' } }, required: ['key', 'value'] } } } },
        responses: { '200': { description: 'Record stored', content: { 'application/json': { schema: { $ref: '#/components/schemas/Record' } } } }, '401': { description: 'Unauthorized' }, '409': { description: 'Idempotency-Key currently being processed (retryable)' } },
      },
    },
    '/v1/get/{key}': {
      get: {
        summary: 'Read one value (404 if missing)',
        parameters: [
          { name: 'key', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'collection', in: 'query', schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'OK', content: { 'application/json': { schema: { $ref: '#/components/schemas/Record' } } } }, '404': { description: 'Not found' } },
      },
    },
    '/v1/delete/{key}': {
      delete: {
        summary: 'Remove a key + Telegram mirror',
        parameters: [
          { name: 'key', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'collection', in: 'query', schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'OK' }, '404': { description: 'Not found' } },
      },
    },
    '/v1/list': {
      get: {
        summary: 'List keys (compact)',
        parameters: [
          { name: 'collection', in: 'query', schema: { type: 'string' } },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 1000 }, description: 'Pagination — applied to the sorted key list. Only used when limit or offset is present.' },
          { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0 }, description: 'Pagination — number of sorted keys to skip. Only used when limit or offset is present.' },
        ],
        responses: { '200': { description: 'OK — when paginated, also includes __pagination { total, limit, offset, hasMore }' } },
      },
    },
    '/v1/export': {
      get: {
        summary: 'Dump {key: value} as JSON',
        parameters: [
          { name: 'collection', in: 'query', schema: { type: 'string' } },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 1000 }, description: 'Pagination — applied to the sorted keys. Only used when limit or offset is present.' },
          { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0 }, description: 'Pagination — number of sorted keys to skip. Only used when limit or offset is present.' },
        ],
        responses: { '200': { description: 'OK — when paginated, data also includes a __pagination { total, limit, offset, hasMore } field' } },
      },
    },
    '/v1/collections': {
      get: { summary: 'List collections', responses: { '200': { description: 'OK' } } },
      post: { summary: 'Create a named collection', responses: { '200': { description: 'OK' } } },
    },
    '/v1/collections/{name}': {
      delete: { summary: 'Delete a collection + all its records', parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'OK' }, '404': { description: 'Not found' } } },
    },
    '/v1/whoami': { get: { summary: 'Verify API key + show counts', responses: { '200': { description: 'OK' } } } },
    '/v1/health': { get: { summary: 'Service health check', responses: { '200': { description: 'OK' } } } },
    '/v1/stats': { get: { summary: 'Usage statistics', responses: { '200': { description: 'OK' } } } },
    '/v1/logs': { get: { summary: 'Recent activity logs', responses: { '200': { description: 'OK' } } } },

    // ─── Files ───────────────────────────────────────────────────────────
    '/v1/files': {
      get: { summary: 'List files', responses: { '200': { description: 'OK' } } },
      post: { summary: 'Upload file (multipart) → /f/<fileId>', responses: { '200': { description: 'OK' } } },
    },
    '/v1/files/{id}': {
      get: { summary: 'Get file metadata', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'OK' }, '404': { description: 'Not found' } } },
      delete: { summary: 'Delete a file', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'OK' }, '404': { description: 'Not found' } } },
    },
    '/v1/files/{id}/link': {
      post: { summary: 'Get a fresh download URL', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'OK' } } },
    },
    '/v1/files/{id}/revoke': {
      post: { summary: 'Revoke the cached download URL', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'OK' } } },
    },

    // ─── Share tokens ─────────────────────────────────────────────────────
    '/v1/share/{token}': {
      get: { summary: 'Public read of one scoped key', security: [], parameters: [{ name: 'token', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'OK' }, '404': { description: 'Not found / revoked' } } },
    },
    '/v1/write/{token}': {
      post: { summary: 'Public write (incr/set/append) to one scoped key', security: [], parameters: [{ name: 'token', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'OK' }, '403': { description: 'Mode not allowed' } } },
    },

    // ─── GraphQL ─────────────────────────────────────────────────────────
    '/api/v1/graphql': {
      post: {
        summary: 'GraphQL query endpoint (subset: records, collections, apiKeys, logs, me)',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { query: { type: 'string' }, variables: { type: 'object' } }, required: ['query'] } } } },
        responses: { '200': { description: 'Standard GraphQL JSON response { data, errors }' } },
      },
    },

    // ─── RPC ─────────────────────────────────────────────────────────────
    '/api/v1/rpc/{name}': {
      post: {
        summary: 'Invoke a built-in RPC function',
        description: 'Built-ins: count_records, sum, aggregate, search, touch.',
        parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string', enum: ['count_records', 'sum', 'aggregate', 'search', 'touch'] } }],
        requestBody: { required: false, content: { 'application/json': { schema: { type: 'object' } } } },
        responses: { '200': { description: 'OK' }, '400': { description: 'Bad request' }, '404': { description: 'Unknown RPC' } },
      },
    },

    // ─── Admin: network + branches ───────────────────────────────────────
    '/api/admin/network': {
      get: { summary: 'Get the current IP allowlist config (admin)', responses: { '200': { description: 'OK' }, '401': { description: 'Admin key required' } } },
      post: { summary: 'Mutate the runtime IP allowlist (admin)', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } }, responses: { '200': { description: 'OK' } } },
    },
    '/api/admin/branches': {
      get: { summary: 'List DB branch snapshots (admin)', responses: { '200': { description: 'OK' } } },
      post: {
        summary: 'Create or restore a DB branch snapshot (admin)',
        description: 'Body { name } creates a snapshot of the store JSON cache. Body { name, action: "restore" } restores it.',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string' }, action: { type: 'string', enum: ['create', 'restore'] } }, required: ['name'] } } } },
        responses: { '200': { description: 'OK' } },
      },
    },
    '/api/admin/branches/{name}': {
      delete: { summary: 'Remove a DB branch snapshot (admin)', parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'OK' }, '404': { description: 'Not found' } } },
    },

    // ─── Email Automation API (privacy-first, MCPEmail) ───────────────────
    '/api/email/send': {
      post: {
        summary: 'Send an automated email via YOUR named MCPEmail credential',
        description:
          'Privacy-first email automation. Auth = YOUR Onyx Base platform key (kv_live_*) — it authenticates you to THIS API and is never forwarded upstream. The "credential" field names an MCPEmail credential stored in your account (see POST /api/credentials/connect); the send hop to MCPEmail uses YOUR mcpe_* key. $VAR_NAME$ placeholders in subject/body/htmlBody are substituted from "variables"; a missing variable aborts the send with 400 missing_variable (never half-rendered). If the credential does not exist the API FAILS CLOSED (404 credential_not_found) — there is no project-wide fallback key. Responses carry a request_id traceable via GET /api/email/status/{requestId}.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  credential: { type: 'string', example: 'personal_email', description: 'Name of the MCPEmail credential to use.' },
                  to: { type: 'string', example: 'user@example.com', description: 'Recipient address (or array of up to 20).' },
                  subject: { type: 'string', example: 'Welcome $NAME$' },
                  body: { type: 'string', example: 'Hello $NAME$, your code is $OTP$.' },
                  htmlBody: { type: 'string', description: 'Optional HTML body (variables apply).' },
                  variables: { type: 'object', example: { NAME: 'Akshay', OTP: '483921' }, description: 'Values for every $VAR_NAME$ used.' },
                  fromName: { type: 'string', description: 'DEPRECATED no-op kept for compatibility — not forwarded upstream. The sender display name is the mcpemails.com inbox identity.' },
                },
                required: ['credential', 'to', 'subject'],
              },
            },
          },
        },
        responses: {
          '200': { description: 'Sent', content: { 'application/json': { schema: { type: 'object', properties: { ok: { type: 'boolean' }, success: { type: 'boolean' }, request_id: { type: 'string', example: 'req_83f2a91' }, credential: { type: 'string' }, variables_applied: { type: 'array', items: { type: 'string' } }, latency_ms: { type: 'integer' } } } } } },
          '400': { description: 'bad_request / bad_recipient / missing_variable { variable, field }' },
          '401': { description: 'invalid_api_key — platform key required' },
          '404': { description: 'credential_not_found — fail closed, no fallback' },
          '429': { description: 'rate_limited (per-IP, per-key or per-credential custom limit)' },
          '502': { description: 'upstream_authentication_failed / upstream_rejected (MCPEmails tool-level refusal, e.g. no mailbox connected) / upstream_error / upstream_rate_limited' },
          '504': { description: 'upstream_timeout' },
        },
      },
    },
    '/api/email/template/send': {
      post: {
        summary: 'Send using a stored template (name) or an inline template',
        description:
          'One template, different variables per request — the stored template is never modified. Body { credential, template: "welcome" | { subject, body, htmlBody? }, to, variables }. Unknown template name → 404 template_not_found. Optional subject/body/htmlBody fields on the request override the template fields.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  credential: { type: 'string', example: 'personal_email' },
                  template: { type: 'string', example: 'welcome', description: 'Stored template name, or an inline { subject, body, htmlBody? } object.' },
                  to: { type: 'string', example: 'user@example.com' },
                  variables: { type: 'object', example: { NAME: 'Akshay', OTP: '483921' } },
                },
                required: ['credential', 'template', 'to'],
              },
            },
          },
        },
        responses: {
          '200': { description: 'Sent (same shape as /api/email/send)' },
          '404': { description: 'template_not_found / credential_not_found' },
          '400': { description: 'missing_variable { variable, field } / bad_request' },
        },
      },
    },
    '/api/email/status/{requestId}': {
      get: {
        summary: 'Status of a previous email request (metadata only)',
        description:
          'Debug by request ID — returns ts, endpoint, credential NAME, status (sent|failed), latency_ms, upstream_status?, error_code?. Never email content, recipients or credentials. Tenant-scoped (you can only see your own requests); 7-day retention; cross-instance entries appear once the metadata snapshot syncs.',
        parameters: [{ name: 'requestId', in: 'path', required: true, schema: { type: 'string', example: 'req_83f2a91' } }],
        responses: { '200': { description: 'Request metadata' }, '404': { description: 'request_not_found' } },
      },
    },
    '/api/email/requests': {
      get: { summary: 'Recent email requests for your account (metadata only, newest first)', responses: { '200': { description: 'OK' } } },
    },
    '/api/email/templates': {
      get: { summary: 'List your stored email templates (with detected $VAR_NAME$ variables)', responses: { '200': { description: 'OK' } } },
      post: {
        summary: 'Create or update a named template',
        description: 'Body { name, subject, body, htmlBody? }. Max 50 templates. Templates contain no secrets.',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string', example: 'welcome' }, subject: { type: 'string', example: 'Welcome, $NAME$' }, body: { type: 'string', example: 'Hello $NAME$, your code is $OTP$.' }, htmlBody: { type: 'string' } }, required: ['name', 'subject', 'body'] } } } },
        responses: { '200': { description: 'Saved' }, '400': { description: 'bad_template' } },
      },
    },
    '/api/email/templates/{name}': {
      get: { summary: 'Fetch one template', parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'OK' }, '404': { description: 'template_not_found' } } },
      delete: { summary: 'Delete a template', parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Deleted' }, '404': { description: 'template_not_found' } } },
    },
    '/api/credentials': {
      get: { summary: 'List your named MCPEmail credentials (masked views only)', description: 'Every entry shows the masked key (mcpe_4c7b1e9a…1f3a) — raw keys are never returned to any client.', responses: { '200': { description: 'OK' } } },
      post: { summary: 'Alias of POST /api/credentials/connect', responses: { '200': { description: 'OK' } } },
    },
    '/api/credentials/connect': {
      post: {
        summary: 'Connect (or update) a NAMED MCPEmail credential',
        description:
          'One-time setup. Body { name, apiKey (mcpe_<64-hex>), label?, fromName? (label only — not forwarded), rateLimitPerMin?, testConnection? }. testConnection defaults to true — the key is validated with a live mcpemails.com initialize handshake before it is stored. The credential is stored in YOUR account (cloudkv + your private pinned Telegram manifest) and mirrored durably; the platform never pools user keys. rateLimitPerMin sets a CUSTOM rate limit for MCPEmail sends through this credential (null/omitted = unlimited up to the platform hard cap).',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  name: { type: 'string', example: 'personal_email', description: '1–64 chars [A-Za-z0-9_-], no leading dash.' },
                  apiKey: { type: 'string', example: 'mcpe_4c7b1e9a0d5f38a2b6e04d17c9f2a58b3d6e0f1a2b4c6d8e0f2a4b6c8d0e1f3a' },
                  label: { type: 'string', example: 'Personal inbox' },
                  fromName: { type: 'string', example: 'My App', description: 'Label only — never forwarded; MCPEmails uses the inbox sender identity.' },
                  rateLimitPerMin: { type: 'integer', example: 30, nullable: true },
                  testConnection: { type: 'boolean', example: true },
                },
                required: ['name', 'apiKey'],
              },
            },
          },
        },
        responses: {
          '200': { description: 'Connected — response carries ONLY the masked view + connection test result' },
          '400': { description: 'bad_key / bad_name / limit_reached' },
          '401': { description: 'invalid_api_key' },
          '502': { description: 'network_error reaching mcpemails.com' },
        },
      },
    },
    '/api/credentials/{name}': {
      get: { summary: 'Masked view of one credential', parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'OK' }, '404': { description: 'credential_not_found' } } },
      delete: { summary: 'Disconnect a credential (sends then fail closed)', parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'Deleted' }, '404': { description: 'credential_not_found' } } },
    },
    '/api/telegram/connect': {
      post: {
        summary: 'Connect your private Telegram configuration channel',
        description:
          'PRIVACY: for private/sensitive automation use YOUR OWN Telegram bot + channel. Body { chatId?, label?, botToken? } — the chat is pinged with the effective bot token BEFORE saving. Your named MCPEmail credentials are mirrored to this private pinned manifest (the durable credential bridge).',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { chatId: { type: 'string', example: '-1001234567890' }, label: { type: 'string' }, botToken: { type: 'string', description: 'Your own bot token; omit to keep, null to clear.' } } } } } },
        responses: { '200': { description: 'Connected (masked response — chat ID never echoed in full)' }, '400': { description: 'Telegram rejected the chat/bot pair' } },
      },
    },
    '/api/telegram/config': {
      get: { summary: 'Telegram bridge status (masked chat ID, never the bot token)', responses: { '200': { description: 'OK' } } },
      put: { summary: 'Same as POST /api/telegram/connect', responses: { '200': { description: 'OK' } } },
      delete: { summary: 'Revert to server-default Telegram config', responses: { '200': { description: 'OK' } } },
    },
    '/api/dashboard/mcpemail-config': {
      get: { summary: 'LEGACY (deprecated) — read the retired single-config state', responses: { '200': { description: 'Legacy view + deprecation notice' } } },
      put: { summary: 'DEPRECATED (410) — use POST /api/credentials/connect', deprecated: true, responses: { '410': { description: 'Gone' } } },
      delete: { summary: 'DEPRECATED (410) — use DELETE /api/credentials/{name}', deprecated: true, responses: { '410': { description: 'Gone' } } },
    },


    // ─── Chunked file upload (any file size) ─────────────────────────────
    '/api/files/upload/init': {
      post: {
        summary: 'Chunked upload — mint the plan (files of ANY size)',
        description:
          'STATELESS protocol v2: the server keeps no session — the client echoes the plan fields on every subsequent call, so ANY instance can serve ANY step (multi-instance serverless safe). Small files (≤ 8 MB) can use the single-shot POST /api/files instead; larger files are split client-side into 4 MB chunks so every request stays under every platform body limit (Vercel ~4.5 MB, Next.js proxy cap). Size is validated against the storage backend ceiling (50 MB cloud Bot API / 2 GB local Bot API) at init time.',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { fileName: { type: 'string' }, mimeType: { type: 'string', example: 'application/octet-stream' }, size: { type: 'integer', format: 'int64', example: 31457280 }, label: { type: 'string' }, isPublic: { type: 'boolean', example: true }, chunkSize: { type: 'integer', example: 4194304 } }, required: ['fileName', 'size'] } } } },
        responses: { '200': { description: 'Plan minted — uploadId + chunkSize/chunkCount (store these client-side and echo them on every call)', content: { 'application/json': { schema: { type: 'object', properties: { uploadId: { type: 'string', format: 'uuid' }, chunkSize: { type: 'integer', example: 4194304 }, chunkCount: { type: 'integer', example: 8 }, storageMode: { type: 'string', enum: ['server', 'custom'] }, maxUploadBytes: { type: 'integer' } } } } } }, '400': { description: 'Invalid size/fileName (max 2 GB)' }, '413': { description: 'File exceeds the storage backend ceiling (50 MB cloud / 2 GB local Bot API)' } },
      },
    },
    '/api/files/upload/chunk': {
      post: {
        summary: 'Upload one chunk (raw binary body) — staged as a Telegram document',
        description:
          'POST the RAW chunk bytes as the request body (Content-Type: application/octet-stream) with the plan echoed as query params. The server stages the chunk as a Telegram document (<uploadId>.part<NNNNNN>) in your resolved storage chat and returns { messageId, fileId } — the client collects one ref per chunk and hands the full set to /complete. A retried index stages a NEW document; keep the newest ref per index.',
        parameters: [
          { name: 'uploadId', in: 'query', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'index', in: 'query', required: true, schema: { type: 'integer' } },
          { name: 'chunkCount', in: 'query', required: true, schema: { type: 'integer' }, description: 'Echoed from init' },
          { name: 'chunkSize', in: 'query', required: true, schema: { type: 'integer' }, description: 'Echoed from init' },
          { name: 'size', in: 'query', required: true, schema: { type: 'integer', format: 'int64' }, description: 'Echoed from init' },
        ],
        requestBody: { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } },
        responses: { '200': { description: 'Chunk staged on Telegram', content: { 'application/json': { schema: { type: 'object', properties: { messageId: { type: 'integer' }, fileId: { type: 'string' }, storageMode: { type: 'string', enum: ['server', 'custom'] }, botApiBaseUrl: { type: 'string', nullable: true }, bytes: { type: 'integer' } } } } } }, '400': { description: 'Wrong chunk size / index out of range' }, '502': { description: 'Telegram rejected the upload' }, '503': { description: 'Storage not configured' } },
      },
    },
    '/api/files/upload/status': {
      post: {
        summary: 'Verify the staged chunk set (getFile metadata only)',
        description: 'POST the collected chunk refs; each is verified against Telegram via getFile (no bytes downloaded). Reports missing and size-mismatched indexes so the client knows exactly what to re-send.',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { uploadId: { type: 'string', format: 'uuid' }, chunkCount: { type: 'integer' }, chunkSize: { type: 'integer' }, size: { type: 'integer', format: 'int64' }, chunks: { type: 'array', items: { type: 'object', properties: { index: { type: 'integer' }, fileId: { type: 'string' }, storageMode: { type: 'string' } } } } }, required: ['chunkCount', 'chunkSize', 'size', 'chunks'] } } } },
        responses: { '200': { description: 'Verification result', content: { 'application/json': { schema: { type: 'object', properties: { complete: { type: 'boolean' }, missing: { type: 'array', items: { type: 'integer' } }, mismatched: { type: 'array', items: { type: 'integer' } }, verified: { type: 'integer' } } } } } }, '405': { description: 'GET is not part of protocol v2 (no server-side session)' } },
      },
    },
    '/api/files/upload/complete': {
      post: {
        summary: 'Assemble + ship to Telegram + register the file',
        description: 'Send the plan + ALL collected chunk refs. ANY instance downloads the staged chunks (each size-verified via getFile first), assembles, verifies the total byte count, uploads to the storage backend via the same path as single-shot, registers the file record, deletes the staged part-messages, and returns the same shape as POST /api/files.',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { uploadId: { type: 'string', format: 'uuid' }, fileName: { type: 'string' }, mimeType: { type: 'string' }, size: { type: 'integer', format: 'int64' }, chunkSize: { type: 'integer' }, chunkCount: { type: 'integer' }, label: { type: 'string', nullable: true }, isPublic: { type: 'boolean' }, chunks: { type: 'array', items: { type: 'object', properties: { index: { type: 'integer' }, messageId: { type: 'integer' }, fileId: { type: 'string' }, storageMode: { type: 'string' } } } } }, required: ['uploadId', 'fileName', 'size', 'chunkSize', 'chunkCount', 'chunks'] } } } },
        responses: { '200': { description: 'File stored', content: { 'application/json': { schema: { type: 'object', properties: { ok: { type: 'boolean' }, file: { $ref: '#/components/schemas/File' } } } } } }, '400': { description: 'Bad refs / corrupt assembly (sizes verified before download)' }, '413': { description: 'File exceeds the storage backend ceiling' } },
      },
    },
    '/api/files/upload/abort': {
      post: {
        summary: 'Discard an in-progress transfer (delete staged Telegram part-messages)',
        description: 'Best-effort deletion of every staged part-message the client collected — call when giving up so the storage chat stays clean.',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { uploadId: { type: 'string', format: 'uuid' }, chunks: { type: 'array', items: { type: 'object', properties: { messageId: { type: 'integer' }, storageMode: { type: 'string' } } } } }, required: ['uploadId', 'chunks'] } } } },
        responses: { '200': { description: '{ deleted, attempted } (best-effort, idempotent)' } },
      },
    },

    // ─── V7 Ignis — instant-access architecture ─────────────────────────
    '/api/v7/boot': {
      get: {
        summary: 'V7 Ignis: one-shot dashboard hydration (ETag/304)',
        description:
          'Returns EVERYTHING the dashboard needs at boot in ONE response: session, records, stats, analytics, collections, API keys, share tokens and recent logs. Carries a strong ETag — send If-None-Match from the previous boot to get an empty 304 when nothing changed (fully instant boot from the client cache, zero payload transfer). Replaces the old 8-request boot storm with a single function invocation.',
        parameters: [
          {
            name: 'If-None-Match',
            in: 'header',
            required: false,
            schema: { type: 'string' },
            description: 'The ETag from your previous /api/v7/boot response. Match → 304 with an empty body.',
          },
        ],
        responses: {
          '200': { description: 'Full boot document', content: { 'application/json': { schema: { type: 'object', properties: { ok: { type: 'boolean', example: true }, data: { type: 'object', properties: { v: { type: 'integer', example: 7 }, arch: { type: 'string', example: 'ignis' }, session: { type: 'object' }, records: { type: 'object' }, stats: { type: 'object' }, analytics: { type: 'object' }, collections: { type: 'object' }, apiKeys: { type: 'object' }, shareTokens: { type: 'object' }, logs: { type: 'object' }, files: { type: 'object' } } } } } } } },
          '304': { description: 'Cached copy still current (empty body)' },
          '401': { description: 'Unauthorized' },
        },
      },
    },
    '/api/v7/batch': {
      post: {
        summary: 'V7 Ignis: batch KV operations in one round trip',
        description:
          'Execute up to 25 KV operations in a single function invocation. Ops: get / set / delete / list (each with optional collection). Per-op authorization mirrors the v1 surface (read scope for get/list, write for set, delete for delete). One op failing never aborts the batch — every op is answered individually. A low-invocation transport for grouped dashboard ops.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  ops: {
                    type: 'array',
                    maxItems: 25,
                    items: {
                      type: 'object',
                      properties: {
                        op: { type: 'string', enum: ['get', 'set', 'delete', 'list'] },
                        key: { type: 'string' },
                        value: {},
                        collection: { type: 'string' },
                      },
                      required: ['op'],
                    },
                  },
                },
                required: ['ops'],
              },
            },
          },
        },
        responses: {
          '200': { description: '{ ok, data: { results: Array<per-op { ok, … } | { ok: false, error, code }> } }' },
          '400': { description: 'Invalid ops array' },
          '401': { description: 'Unauthorized' },
        },
      },
    },
  },
}

/**
 * GET /api/openapi.json
 *
 * The hand-authored SPEC (rich schemas, examples, request bodies) is the
 * BASE; every endpoint registered in UNIFIED_ENDPOINTS (the same array
 * llms.txt and /docs generate from) is merged in — hand-written entries
 * win, registry entries fill every gap. Result: the OpenAPI document can
 * no longer drift from the implemented routes (PRD §3: "OpenAPI —
 * automatically generated API specification").
 */

import { UNIFIED_ENDPOINTS } from '@/lib/api-registry'

export async function GET() {
  // Registry → OpenAPI operation stubs.
  const generated: Record<string, Record<string, unknown>> = {}
  for (const e of UNIFIED_ENDPOINTS) {
    generated[e.path] ??= {}
    const method = e.method.toLowerCase()
    if (generated[e.path][method]) continue // first registration wins
    // Query params from the registry docs.
    const parameters = (e.params ?? []).map((p) => ({
      name: p.name,
      in: 'query',
      required: !!p.required,
      description: p.description,
      schema: { type: 'string' },
    }))
    // Path params auto-derived from {placeholders} in the path.
    const pathParams = [...e.path.matchAll(/\{([^}]+)\}/g)].map((m) => ({
      name: m[1],
      in: 'path',
      required: true,
      description: `${m[1]} identifier`,
      schema: { type: 'string' },
    }))
    generated[e.path][method] = {
      summary: e.summary,
      description: e.response ? `Response: ${e.response}` : undefined,
      security: e.auth === 'none' ? [] : [{ bearerAuth: [] }, { shareTokenHeader: [] }],
      parameters: [...pathParams, ...parameters],
      responses: {
        '200': { description: 'Success — { success: true, data, meta }' },
        '400': { description: 'Validation error — { success: false, error: { code, message } }' },
        '401': { description: 'Authentication required' },
        '403': { description: 'Permission denied' },
        '404': { description: 'Not found' },
      },
    }
  }

  // Merge: hand-written paths win, generated entries fill the gaps.
  const spec = JSON.parse(JSON.stringify(SPEC)) as typeof SPEC & { components: { securitySchemes: Record<string, unknown> } }
  spec.paths = { ...generated, ...spec.paths }

  // Both credential schemes are declared (PRD §3: one auth system).
  spec.components.securitySchemes = {
    ...spec.components.securitySchemes,
    shareTokenHeader: {
      type: 'apiKey',
      in: 'header',
      name: 'X-Share-Token',
      description: 'Share token (stok_…) — also accepted as a Bearer credential. Permission-checked everywhere: public never means write.',
    },
  }

  return NextResponse.json(spec, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
      'Access-Control-Allow-Origin': '*',
    },
  })
}
