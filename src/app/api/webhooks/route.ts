import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Webhooks (PRD §5.4) ──────────────────────────────────────────────────
 *
 * GET /api/webhooks — list hooks + recent deliveries (?deliveries=50).
 * POST /api/webhooks — create { url, events?: ['record.set','record.delete',
 *   'file.upload','token.use','token.revoke','backup.create','backup.restore','webhook.test'],
 *   secret?, active? }. HMAC-SHA256 signature header on every delivery;
 *   retries with capped history; `secret` shown only at create/rotate time.
 * POST /api/webhooks/{id}/test exists on the /{id} route.
 */
async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listWebhooks, listWebhookDeliveries, WEBHOOK_EVENTS } = await import('@/lib/db-features')
  const hooks = await listWebhooks(cred.cred.user)
  const wantDeliveries = req.nextUrl.searchParams.get('deliveries')
  const deliveries = wantDeliveries ? await listWebhookDeliveries(cred.cred.user, Math.min(Number(wantDeliveries) || 50, 200)) : undefined
  return uok({
    webhooks: hooks.map((h) => ({
      id: h.id, url: h.url, events: h.events, active: h.active, createdAt: h.createdAt,
      maskedSecret: h.secret.slice(0, 10) + '…',
    })),
    availableEvents: WEBHOOK_EVENTS,
    deliveries,
  })
}

async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const url = String(body.url ?? '').trim()
  if (!/^https?:\/\//i.test(url)) return uerr('VALIDATION_ERROR', 'Field `url` must be an http(s) URL.', 400)
  const { createWebhook, WEBHOOK_EVENTS } = await import('@/lib/db-features')
  const events = Array.isArray(body.events) ? (body.events as string[]).filter((e) => (WEBHOOK_EVENTS as readonly string[]).includes(e)) : []
  try {
    const h = await createWebhook(cred.cred.user, {
      url,
      events,
      secret: body.secret ? String(body.secret) : undefined,
      active: body.active !== false,
    })
    return uok({
      id: h.id, url: h.url, events: h.events, active: h.active, createdAt: h.createdAt,
      secret: h.secret, // shown once at creation
      signature: 'Deliveries carry: X-OnyxBase-Signature: sha256=<hmac of the raw body with this secret>',
    }, 201)
  } catch (e) {
    return uerr('VALIDATION_ERROR', e instanceof Error ? e.message : String(e), 400)
  }
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
