import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { listWebhooks, createWebhook, listWebhookDeliveries, WEBHOOK_EVENTS } from '@/lib/db-features'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/v1/webhooks — list webhooks (+ recent deliveries with ?deliveries=1).
 */
async function GET_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const webhooks = await listWebhooks(user)
  const deliveries =
    req.nextUrl.searchParams.get('deliveries') === '1'
      ? await listWebhookDeliveries(user, 50)
      : undefined
  return ok({
    webhooks: webhooks.map((w) => ({
      ...w,
      secret: `${w.secret.slice(0, 8)}…`, // prefix only — the full secret is shown once at creation
    })),
    availableEvents: WEBHOOK_EVENTS,
    ...(deliveries !== undefined ? { deliveries } : {}),
  })
}

/**
 * POST /api/v1/webhooks — register a webhook.
 * Body: { "url": "https://…", "events": ["record.set", …] (default all),
 *         "secret": "optional" (auto-generated when omitted) }
 * Response includes the FULL secret once — copy it now.
 */
async function POST_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const body = await req.json().catch(() => ({}))
  const url = typeof body.url === 'string' ? body.url.trim() : ''
  if (!/^https?:\/\//i.test(url)) return fail('`url` must be a http(s) URL.', 400)
  const events = Array.isArray(body.events)
    ? (body.events as string[]).filter((e) => (WEBHOOK_EVENTS as readonly string[]).includes(e))
    : []
  if (Array.isArray(body.events) && events.length === 0) {
    return fail(`\`events\` must be a subset of: ${WEBHOOK_EVENTS.join(', ')}.`, 400)
  }
  const secret =
    typeof body.secret === 'string' && body.secret.trim().length >= 8 ? body.secret.trim() : undefined

  try {
    const hook = await createWebhook(user, { url, events, secret })
    return ok({ webhook: hook })
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'Webhook creation failed.', 400)
  }
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
