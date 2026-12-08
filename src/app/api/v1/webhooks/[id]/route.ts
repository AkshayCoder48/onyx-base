import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { updateWebhook, deleteWebhook, fireWebhook } from '@/lib/db-features'

export const runtime = 'nodejs'
export const maxDuration = 60

type Ctx = { params: Promise<{ id: string }> }

/**
 * PATCH /api/v1/webhooks/[id] — edit { url?, events?, active? }.
 */
export async function PATCH(req: NextRequest, { params }: Ctx) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { id } = await params

  const body = await req.json().catch(() => ({}))
  const updated = await updateWebhook(user, id, {
    url: typeof body.url === 'string' ? body.url.trim() : undefined,
    events: Array.isArray(body.events) ? (body.events as string[]) : undefined,
    active: typeof body.active === 'boolean' ? body.active : undefined,
  })
  if (!updated) return fail('Webhook not found.', 404)
  return ok({ webhook: { ...updated, secret: `${updated.secret.slice(0, 8)}…` } })
}

/**
 * DELETE /api/v1/webhooks/[id] — remove the webhook.
 */
export async function DELETE(req: NextRequest, { params }: Ctx) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { id } = await params
  const removed = await deleteWebhook(user, id)
  if (!removed) return fail('Webhook not found.', 404)
  return ok({ deleted: true, id })
}

/**
 * POST /api/v1/webhooks/[id] — fire a TEST event ("webhook.test") now.
 * Returns immediately; check the delivery log for the outcome
 * (GET /api/v1/webhooks?deliveries=1).
 */
export async function POST(req: NextRequest, { params }: Ctx) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { id } = await params

  // The test event rides the SAME delivery pipeline (HMAC-signed, retries).
  fireWebhook(user, 'webhook.test', { id, note: 'manual test', at: new Date().toISOString() })
  return ok({ fired: true, id, event: 'webhook.test', note: 'Delivery runs in the background — check /api/v1/webhooks?deliveries=1.' })
}
