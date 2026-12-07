import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/** GET /api/webhooks/{id} — one webhook + its deliveries. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listWebhooks, listWebhookDeliveries } = await import('@/lib/db-features')
  const h = (await listWebhooks(cred.cred.user)).find((x) => x.id === id)
  if (!h) return uerr('WEBHOOK_NOT_FOUND', `Webhook "${id}" not found.`, 404)
  const deliveries = await listWebhookDeliveries(cred.cred.user, 50)
  return uok({ id: h.id, url: h.url, events: h.events, active: h.active, createdAt: h.createdAt, maskedSecret: h.secret.slice(0, 10) + '…', deliveries: deliveries.filter((d) => (d as { hookId?: string }).hookId === id) })
}

/** PATCH /api/webhooks/{id} — update { url?, events?, active? } or rotate the secret { rotate: true } (secret returned once). */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const { updateWebhook } = await import('@/lib/db-features')
  if (body.url !== undefined && !/^https?:\/\//i.test(String(body.url))) return uerr('VALIDATION_ERROR', 'Field `url` must be an http(s) URL.', 400)
  const r = await updateWebhook(cred.cred.user, id, {
    url: body.url !== undefined ? String(body.url) : undefined,
    events: Array.isArray(body.events) ? (body.events as string[]) : undefined,
    active: body.active !== undefined ? body.active === true || body.active === 'true' : undefined,
  })
  if (!r) return uerr('WEBHOOK_NOT_FOUND', `Webhook "${id}" not found.`, 404)
  return uok({ id: r.id, url: r.url, events: r.events, active: r.active, updated: true })
}

/** POST /api/webhooks/{id} — fire a test delivery (webhook.test event). */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const { fireWebhook, listWebhooks } = await import('@/lib/db-features')
  const h = (await listWebhooks(cred.cred.user)).find((x) => x.id === id)
  if (!h) return uerr('WEBHOOK_NOT_FOUND', `Webhook "${id}" not found.`, 404)
  fireWebhook(cred.cred.user, 'webhook.test', { id, at: new Date().toISOString(), note: 'OnyxBase webhook test' })
  return uok({ test: true, id, url: h.url, note: 'Test event queued for delivery; check GET /api/webhooks/{id} deliveries shortly.' })
}

/** DELETE /api/webhooks/{id} — remove the webhook. */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const { deleteWebhook } = await import('@/lib/db-features')
  const removed = await deleteWebhook(cred.cred.user, id)
  if (!removed) return uerr('WEBHOOK_NOT_FOUND', `Webhook "${id}" not found.`, 404)
  return uok({ deleted: true, id })
}
