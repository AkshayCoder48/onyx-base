import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * /api/fusion/security — Vault + secure-config features.
 * (Share-token management stays on its existing dashboard route; Share LINKS
 * live under /api/fusion/storage.)
 */
export const POST = withApiHandler({
  operation: 'fusion.security.dispatch',
  handler: async (req, ctx) => {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const feature = String(body.feature ?? '')
    const op = String(body.op ?? '')
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser

    if (feature === 'vault') {
      const vault = await import('@/lib/fusion/vault')
      if (op === 'create') {
        const r = await vault.createVaultSecret(user, {
          name: String(body.name ?? ''),
          value: String(body.value ?? ''),
          group: body.group ? String(body.group) : undefined,
        })
        if (!r.ok) return ctx.fail(String(r.error), 400)
        return ctx.ok({ secret: r.secret })
      }
      if (op === 'list') {
        return ctx.ok({ secrets: await vault.listVault(user, body.group ? String(body.group) : undefined) })
      }
      if (op === 'read') {
        // The plaintext is revealed ONLY here (owner-authed) — never in lists.
        const r = await vault.readVaultSecret(user, String(body.name ?? ''))
        if (!r.ok) return ctx.fail(String(r.error), 404)
        return ctx.ok({ value: r.value })
      }
      if (op === 'update') {
        const r = await vault.updateVaultSecret(user, String(body.name ?? ''), {
          value: body.value !== undefined ? String(body.value) : undefined,
          newName: body.newName ? String(body.newName) : undefined,
          newGroup: body.newGroup ? String(body.newGroup) : undefined,
        })
        if (!r.ok) return ctx.fail(String(r.error), 400)
        return ctx.ok({ secret: r.secret })
      }
      if (op === 'delete') {
        const r = await vault.deleteVaultSecret(user, String(body.name ?? ''))
        if (!r.ok) return ctx.fail(String(r.error), 404)
        return ctx.ok({ deleted: true })
      }
      if (op === 'stats') return ctx.ok({ ...(await vault.vaultStats(user)) })
    }

    return ctx.fail(`Unknown feature/op: ${feature || '—'}/${op || '—'}`, 400)
  },
})
