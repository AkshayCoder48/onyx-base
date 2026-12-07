import { NextRequest } from 'next/server'
import { UNIFIED_ENDPOINTS, EXTRA_GROUPS } from '@/lib/api-registry'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET /llms.txt — concise AI-agent entry point (llmstxt.org convention).
 * What OnyxBase is, the base URL, both auth methods, the endpoint list,
 * and links to the full docs. The COMPLETE reference lives at /llms-full.txt.
 */
export async function GET(req: NextRequest) {
  const origin = new URL(req.url).origin
  const lines: string[] = []

  lines.push(`# OnyxBase`)
  lines.push('')
  lines.push(`> The free backend that lives in Telegram: key-value database, file storage, AI gateway, and knowledge base — one flat REST API, no paid dependencies.`)
  lines.push('')
  lines.push(`OnyxBase is a Next.js backend-as-a-service that uses your own Telegram bot's chat as its durable storage layer. Every record, file, and API-key mutation is mirrored into Telegram; a fast local index serves reads. Free and unlimited: no storage caps, no API quotas, no paid tiers — the only cost is your own Telegram bot (free from @BotFather).`)
  lines.push('')
  lines.push(`## Base URL`)
  lines.push('')
  lines.push(`\`${origin}/api\``)
  lines.push('')
  lines.push(`## Authentication (works on EVERY endpoint)`)
  lines.push('')
  lines.push(`1. **API key**: \`Authorization: Bearer <kv_live_…>\` — mint in the dashboard (Developer → API keys) or via \`POST /api/apikeys\`. Supports scopes (read/write/delete/files), collection allowlists, expiry, rate limits, and instant revocation. The secret is shown exactly ONCE at creation.`)
  lines.push(`2. **Share token**: \`Authorization: Bearer <stok_…>\` (or \`X-Share-Token: <stok_…>\`) — mint via \`POST /api/tokens\` with explicit permissions. Read-only by default; write must be granted explicitly. Tokens are permission-checked everywhere — public never means write.`)
  lines.push('')
  lines.push(`Both methods work identically across every endpoint below. Revoked/expired credentials stop working immediately.`)
  lines.push('')
  lines.push(`## Response envelope`)
  lines.push('')
  lines.push('Success: `{ "success": true, "data": { … }, "meta": { "requestId": "req_…" } }`')
  lines.push('Error: `{ "success": false, "error": { "code": "VALIDATION_ERROR", "message": "…" }, "meta": { "requestId": "req_…" } }`')
  lines.push('')
  lines.push(`## Capabilities`)
  lines.push('')
  lines.push(`- Spaces, collections, keys: full CRUD, TTL, tags, atomic ops, batch, query, search`)
  lines.push(`- Files: upload (multipart), streaming download, delete, metadata`)
  lines.push(`- Credentials: API keys + share tokens with mint/list/rotate/revoke`)
  lines.push(`- Cache, counters, app config (feature flags)`)
  lines.push(`- Realtime SSE change-feed, webhooks with HMAC signatures`)
  lines.push(`- AI gateway (OpenAI-compatible): chat, streaming, tools, image generation — anonymous access works`)
  lines.push(`- Knowledge base (Recall): spaces, documents, search with citations`)
  lines.push('')
  lines.push(`## Endpoints`)
  lines.push('')
  for (const e of UNIFIED_ENDPOINTS) {
    lines.push(`- [${e.method} ${e.path}]: ${e.summary}`)
  }
  lines.push('')
  lines.push(`## Extra groups`)
  lines.push('')
  for (const g of EXTRA_GROUPS) {
    lines.push(`### ${g.title}`)
    lines.push(g.blurb)
    for (const e of g.endpoints) lines.push(`- ${e}`)
    lines.push('')
  }
  lines.push(`## Limits`)
  lines.push('')
  lines.push(`- Key value: 256 KB · batch: 100 ops · JSON body: 1 MB`)
  lines.push(`- File upload: 50 MB (cloud Bot API) / 2 GB (self-hosted Local Bot API server)`)
  lines.push(`- No quotas, no paid tiers. Don't claim unlimited capacity where your host imposes limits — OnyxBase itself adds none.`)
  lines.push('')
  lines.push(`## Documentation`)
  lines.push('')
  lines.push(`- Complete reference with request/response examples: ${origin}/llms-full.txt`)
  lines.push(`- OpenAPI 3.1 spec: ${origin}/openapi.json`)
  lines.push(`- Developer docs page: ${origin}/docs`)
  lines.push(`- Discovery endpoint: ${origin}/api/info`)
  lines.push('')
  lines.push(`## Quick start`)
  lines.push('')
  lines.push('```bash')
  lines.push('# 1. Create a space')
  lines.push(`curl -X POST ${origin}/api/spaces -H "Authorization: Bearer $ONYX_KEY" -H "Content-Type: application/json" -d '{"name":"my-app"}'`)
  lines.push('')
  lines.push('# 2. Store data')
  lines.push(`curl -X PUT ${origin}/api/keys/user_42 -H "Authorization: Bearer $ONYX_KEY" -H "Content-Type: application/json" -d '{"value":{"name":"Alex","role":"admin"}}'`)
  lines.push('')
  lines.push('# 3. Read it back')
  lines.push(`curl ${origin}/api/keys/user_42 -H "Authorization: Bearer $ONYX_KEY"`)
  lines.push('```')
  lines.push('')
  lines.push(`# AI agents: read /llms-full.txt for the complete endpoint reference with examples.`)

  return new Response(lines.join('\n'), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}
