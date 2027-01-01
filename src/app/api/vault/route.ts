import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * ── Vault API (PRD §2 "Vault" + §7 priority 4) ────────────────────────────
 *
 * Secure application-secret storage for API consumers. The Vault lib
 * (src/lib/fusion/vault.ts) already exists for dashboard users — this flat
 * /api/vault surface extends it to API keys and share tokens with the same
 * AES-256-GCM sealing, plus:
 *
 *   - Store API keys + environment-variable-style secrets.
 *   - Encrypted secret values (AES-256-GCM; never present in lists/logs).
 *   - Read secrets through authorized API requests (permission-checked).
 *   - Secret rotation (new value; audit trail keeps just the timestamps).
 *   - Separate secrets per application (groups = apps).
 *
 * GET    /api/vault               — list secrets (masked: name, group, version,
 *                                   rotation timestamps — NEVER the value).
 * GET    /api/vault?reveal=<name>  — reveal the decrypted value (read perm).
 * POST   /api/vault               — seal { name, value, group? }.
 * PUT    /api/vault               — rotate { name, value, newGroup?, newName? }.
 * DELETE /api/vault?name=          — delete.
 * GET    /api/vault/stats         — count + groups.
 *
 * SECURITY: values are ONLY ever returned on ?reveal=<name> (never in
 * lists, never in logs), and the lib strips them from every other path.
 */

async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const vault = await import('@/lib/fusion/vault')
  const user = cred.cred.user
  const p = req.nextUrl.searchParams

  const reveal = p.get('reveal')
  if (reveal) {
    // PRD: "Read secrets through authorized API requests." — resolved above.
    const r = await vault.readVaultSecret(user, reveal)
    if (!r.ok) return uerr('SECRET_NOT_FOUND', String(r.error), 404)
    return uok({ name: reveal, value: r.value, revealedAt: new Date().toISOString() })
  }
  if (p.get('stats') === '1') {
    return uok(await vault.vaultStats(user))
  }
  return uok({ secrets: await vault.listVault(user, p.get('group') ?? undefined) })
}

async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const vault = await import('@/lib/fusion/vault')
  const body = await jsonBody(req)
  const name = String(body.name ?? '').trim()
  if (!name) return uerr('VALIDATION_ERROR', 'Field `name` is required.', 400)
  if (body.value === undefined || body.value === null) return uerr('VALIDATION_ERROR', 'Field `value` is required.', 400)
  const value = String(body.value)
  if (value.length > 64 * 1024) return uerr('PAYLOAD_TOO_LARGE', 'Secret value exceeds the 64k-character limit.', 413)
  const r = await vault.createVaultSecret(cred.cred.user, { name, value, group: body.group ? String(body.group) : undefined })
  if (!r.ok) return uerr('VALIDATION_ERROR', String(r.error), 400)
  return uok({ secret: r.secret }, 201)
}

async function PUT_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const vault = await import('@/lib/fusion/vault')
  const body = await jsonBody(req)
  const name = String(body.name ?? '').trim()
  if (!name) return uerr('VALIDATION_ERROR', 'Field `name` is required.', 400)
  const r = await vault.updateVaultSecret(cred.cred.user, name, {
    value: body.value !== undefined ? String(body.value) : undefined,
    newName: body.newName ? String(body.newName) : undefined,
    newGroup: body.newGroup ? String(body.newGroup) : undefined,
  })
  if (!r.ok) return uerr('SECRET_NOT_FOUND', String(r.error), 404)
  return uok({ secret: r.secret, rotated: body.value !== undefined })
}

async function DELETE_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'delete')
  if (!cred.ok) return cred.res
  const vault = await import('@/lib/fusion/vault')
  const name = req.nextUrl.searchParams.get('name') ?? ''
  if (!name) return uerr('VALIDATION_ERROR', 'Query parameter `name` is required.', 400)
  const r = await vault.deleteVaultSecret(cred.cred.user, name)
  if (!r.ok) return uerr('SECRET_NOT_FOUND', String(r.error), 404)
  return uok({ deleted: true, name })
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
export const PUT = withAccount(PUT_handler)
export const DELETE = withAccount(DELETE_handler)
