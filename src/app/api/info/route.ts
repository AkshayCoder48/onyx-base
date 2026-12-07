import { NextRequest } from 'next/server'
import { uok, uerr } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET /api/info — public API discovery document (no auth).
 *
 * Tells a developer (or an AI agent) everything needed to start: who we
 * are, the base URL, both auth methods, and the full endpoint list.
 */
export async function GET(req: NextRequest) {
  const origin = new URL(req.url).origin
  return uok({
    name: 'OnyxBase',
    tagline: 'The backend that lives in Telegram — free key-value + file storage, AI gateway, knowledge base.',
    apiBaseUrl: `${origin}/api`,
    auth: {
      apiKey: 'Authorization: Bearer <kv_live_… API key>',
      shareToken: 'Authorization: Bearer <stok_… share token>  (or X-Share-Token: <token>)',
      note: 'Both work on EVERY endpoint. Share tokens are permission-checked: read tokens can never write.',
    },
    capabilities: [
      'spaces: create/list/update/delete workspaces',
      'collections: full lifecycle + counts',
      'keys: CRUD, TTL, tags, bulk, atomic counters, query, search',
      'files: upload/download/list/delete/metadata (multipart or JSON)',
      'tokens: share-token mint/list/revoke',
      'apikeys: create/list/rotate/revoke',
      'cache: namespaced KV cache with TTL',
      'counters: atomic increments for analytics',
      'appconfig: feature flags + versioned config docs',
      'batch: multi-op requests in one call',
      'events: SSE realtime stream',
      'webhooks: event notifications with HMAC signatures',
      'stats: database + storage statistics',
      'health: health + readiness',
      'ai: /api/ai/v1/* OpenAI-compatible gateway (chat, models)',
    ],
    endpoints: {
      spaces: ['GET|POST /api/spaces', 'GET|PATCH|DELETE /api/spaces/{spaceId}'],
      collections: ['GET|POST /api/collections', 'GET|PATCH|DELETE /api/collections/{name}'],
      keys: [
        'GET|POST /api/keys', 'GET|PUT|PATCH|DELETE /api/keys/{key}',
        'POST /api/keys/mget', 'POST /api/keys/bulk',
      ],
      atomic: ['POST /api/atomic  (incr|decr|cas|upsert)'],
      query: ['POST /api/query  (filter/sort/paginate over a collection)'],
      search: ['GET /api/search?q='],
      files: ['GET|POST /api/files', 'GET|DELETE /api/files/{fileId}'],
      tokens: ['GET|POST /api/tokens', 'GET|DELETE|PATCH /api/tokens/{id}'],
      apikeys: ['GET|POST /api/apikeys', 'PATCH|DELETE /api/apikeys/{id}'],
      cache: ['GET|POST|PUT|DELETE /api/cache', 'POST /api/cache/increment'],
      counters: ['POST /api/counters  (hit|event)', 'GET /api/counters/{name}'],
      appconfig: ['GET|POST /api/appconfig', 'GET|PUT|DELETE /api/appconfig/{key}'],
      batch: ['POST /api/batch  { operations: [...] }'],
      events: ['GET /api/events  (SSE realtime)'],
      webhooks: ['GET|POST /api/webhooks', 'GET|PATCH|DELETE /api/webhooks/{id}'],
      stats: ['GET /api/stats'],
      searchKeys: ['GET /api/search'],
      ai: ['GET /api/ai/v1/models', 'POST /api/ai/v1/chat/completions', 'POST /api/ai/v1/images/generations'],
      recall: ['GET|POST /api/recall/spaces', 'GET|POST /api/recall/documents', 'POST /api/recall/search'],
    },
    docs: {
      llms: '/llms.txt',
      llmsFull: '/llms-full.txt',
      docs: '/docs',
      openapi: '/openapi.json',
      playground: 'Dashboard → Playground (uses these exact routes)',
    },
    limits: {
      maxValueBytes: 262144,
      maxBatchOps: 100,
      maxBodyBytes: 1048576,
      maxUploadBytes: '50 MB (cloud Bot API) / 2 GB (self-hosted Local Bot API)',
      note: 'No quotas, no paid tiers — the only cost is your own Telegram bot.',
    },
  })
}
