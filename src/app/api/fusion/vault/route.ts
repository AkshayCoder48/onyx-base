import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET    /api/fusion/vault — list secrets (masked) (?group=).
 * POST   /api/fusion/vault — seal { name, value, group? }.
 * PUT    /api/fusion/vault — update { name, value?, newName?, newGroup? }.
 * GET    /api/fusion/vault?reveal=<name> — reveal the decrypted value (owner only).
 * DELETE /api/fusion/vault?name= — delete.
 * Values are AES-256-GCM sealed; NEVER present in lists or logs.
 */
export const GET = withApiHandler({
  operation: 'fusion.vault.list',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const vault = await import('@/lib/fusion/vault')
    const p = req.nextUrl.searchParams
    const reveal = p.get('reveal')
    if (reveal) {
      const r = await vault.readVaultSecret(user, reveal)
      if (!r.ok) return ctx.fail(String(r.error), 404)
      return ctx.ok({ name: reveal, value: r.value })
    }
    return ctx.ok({ secrets: await vault.listVault(user, p.get('group') ?? undefined) })
  },
})

export const POST = withApiHandler({
  operation: 'fusion.vault.create',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const vault = await import('@/lib/fusion/vault')
    const body = (await req.json().catch(() => ({}))) as { name?: string; value?: string; group?: string }
    if (!body.name || body.value === undefined) return ctx.fail('Fields `name` and `value` are required.', 400)
    const r = await vault.createVaultSecret(user, { name: body.name, value: body.value, group: body.group })
    if (!r.ok) return ctx.fail(String(r.error), 400)
    return ctx.ok({ secret: r.secret })
  },
})

export const PUT = withApiHandler({
  operation: 'fusion.vault.update',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const vault = await import('@/lib/fusion/vault')
    const body = (await req.json().catch(() => ({}))) as { name?: string; value?: string; newName?: string; newGroup?: string }
    if (!body.name) return ctx.fail('Field `name` is required.', 400)
    const r = await vault.updateVaultSecret(user, body.name, {
      value: body.value,
      newName: body.newName,
      newGroup: body.newGroup,
    })
    if (!r.ok) return ctx.fail(String(r.error), 400)
    return ctx.ok({ secret: r.secret })
  },
})

export const DELETE = withApiHandler({
  operation: 'fusion.vault.delete',
  handler: async (req, ctx) => {
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser
    const vault = await import('@/lib/fusion/vault')
    const name = req.nextUrl.searchParams.get('name') ?? ''
    if (!name) return ctx.fail('Query parameter `name` is required.', 400)
    const r = await vault.deleteVaultSecret(user, name)
    if (!r.ok) return ctx.fail(String(r.error), 404)
    return ctx.ok({ deleted: true })
  },
})
