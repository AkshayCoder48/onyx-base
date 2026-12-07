import { NextRequest } from 'next/server'
import { UNIFIED_ENDPOINTS } from '@/lib/api-registry'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET /openapi.json — OpenAPI 3.1 spec generated from the SAME registry
 * as /llms.txt and /llms-full.txt (PRD §6: the spec must stay synchronized
 * with the backend — here it CANNOT drift, it derives from one array).
 *
 * Covers the entire flat /api/* unified surface. The legacy /v1/* surface
 * remains documented by /api/openapi.json (kept for existing integrations).
 */
export async function GET(req: NextRequest) {
  const origin = new URL(req.url).origin

  const paths: Record<string, Record<string, unknown>> = {}
  for (const e of UNIFIED_ENDPOINTS) {
    // OpenAPI path: {param} placeholders already match.
    const op = buildOperation(e)
    paths[e.path] ??= {}
    paths[e.path][e.method.toLowerCase()] = op
  }

  const spec = {
    openapi: '3.1.0',
    info: {
      title: 'OnyxBase Unified API',
      version: '2.0.0',
      summary: 'The free backend that lives in Telegram — one flat REST namespace, API keys + share tokens.',
      description: [
        'Every feature is a REST endpoint under /api. Authentication: API key OR share token, both as `Authorization: Bearer …`.',
        'Response envelope: {"success": true, "data": …, "meta": {"requestId"}}.',
        'Free: no quotas, no paid dependencies. Limits: value 256 KB, batch 100 ops, files 50 MB (cloud) / 2 GB (self-hosted).',
        'Full human/AI docs: /llms.txt (concise), /llms-full.txt (complete reference).',
      ].join('\n'),
    },
    servers: [{ url: `${origin}/api`, description: 'Unified API base' }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'API key (kv_live_…) OR share token (stok_…). Share tokens may also use X-Share-Token.',
        },
        shareTokenHeader: { type: 'apiKey', in: 'header', name: 'X-Share-Token', description: 'Alternative to Bearer for share tokens.' },
      },
      schemas: {
        Envelope: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: { description: 'Endpoint payload.' },
            error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' } } },
            meta: { type: 'object', properties: { requestId: { type: 'string' } } },
          },
          required: ['success'],
        },
      },
    },
    tags: [
      { name: 'discovery', description: 'API info + health' },
      { name: 'spaces', description: 'Workspaces (namespace of collections)' },
      { name: 'collections', description: 'Collection lifecycle' },
      { name: 'keys', description: 'Key-value CRUD, bulk, mget' },
      { name: 'atomic', description: 'Atomic single-key operations' },
      { name: 'batch', description: 'Multi-op requests' },
      { name: 'query', description: 'Filtered/paginated collection queries' },
      { name: 'search', description: 'Full key search' },
      { name: 'files', description: 'File storage' },
      { name: 'tokens', description: 'Share tokens' },
      { name: 'apikeys', description: 'API keys' },
      { name: 'cache', description: 'Namespaced cache' },
      { name: 'counters', description: 'Analytics counters' },
      { name: 'appconfig', description: 'Feature flags / config' },
      { name: 'events', description: 'Realtime SSE' },
      { name: 'webhooks', description: 'Event notifications' },
      { name: 'stats', description: 'Usage statistics' },
    ],
    paths,
  }

  return new Response(JSON.stringify(spec, null, 2), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

function buildOperation(e: (typeof UNIFIED_ENDPOINTS)[number]): Record<string, unknown> {
  const tag = e.path.split('/')[2]?.replace(/s$/, '') || 'discovery'
  const params = (e.params ?? []).map((q) => ({
    name: q.name,
    in: e.method === 'GET' || e.method === 'DELETE' ? 'query' : 'body',
    required: Boolean(q.required),
    description: q.description,
    schema: { type: 'string' },
  }))
  return {
    summary: e.summary,
    tags: [tag],
    security: e.auth === 'none' ? [] : [{ bearerAuth: [] }, { shareTokenHeader: [] }],
    parameters: params.filter((x) => x.in === 'query'),
    requestBody: ['POST', 'PUT', 'PATCH'].includes(e.method)
      ? { content: { 'application/json': { schema: { type: 'object' } } } }
      : undefined,
    responses: {
      '200': { description: 'Success envelope', content: { 'application/json': { schema: { $ref: '#/components/schemas/Envelope' } } } },
      '401': { description: 'Authentication required (no/invalid credential)' },
      '403': { description: 'Permission denied (credential lacks the needed permission)' },
      '404': { description: 'Resource not found' },
    },
  }
}
