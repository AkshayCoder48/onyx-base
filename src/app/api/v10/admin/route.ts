import { NextRequest } from 'next/server'
import { cachedAccounts, commitAccount, type Account, withAccount } from '@/lib/account'
import { authenticateAdmin, fail, ok } from '@/lib/auth'
import { engineStats } from '@/lib/kvdb/engine'
import { currentContext, sealCapability } from '@/lib/mtproto/context'
import { metrics, poolSize } from '@/lib/mtproto/core'
import { registryIsPersistent } from '@/lib/registry'

export const runtime = 'nodejs'

/** System health, statistics, diagnostics and error log (this server instance). */
export const GET = withAccount(async (req: NextRequest) => {
  if (!(await authenticateAdmin(req.headers.get('authorization')))) return fail('Administrator access required.', 403)
  const kv = (currentContext().account as Account).kv
  const byKind: Record<string, number> = {}
  for (const e of kv.all()) {
    const kind = e.key.split(':').slice(0, e.key.startsWith('rec:') ? 1 : 2).join(':')
    byKind[kind] = (byKind[kind] ?? 0) + 1
  }
  return ok({
    connections: poolSize(),
    cachedDatabases: cachedAccounts(),
    rpc: { ...metrics, avgMs: metrics.rpc ? Math.round(metrics.totalMs / metrics.rpc) : 0 },
    engine: engineStats,
    ownDatabase: { entries: kv.all().length, indexRevision: kv.revision, byKind },
    registry: {
      persistent: registryIsPersistent(),
      // set as ONYXBASE_REGISTRY_TOKEN to keep the user registry in your Saved Messages
      token: registryIsPersistent() ? null : sealCapability('registry'),
    },
  })
})

/** POST { action: 'reload-cache' | 'rebuild-index' } */
export const POST = withAccount(async (req: NextRequest) => {
  if (!(await authenticateAdmin(req.headers.get('authorization')))) return fail('Administrator access required.', 403)
  const account = currentContext().account as Account
  const { action } = await req.json().catch(() => ({ action: '' }))
  if (action === 'reload-cache') {
    await commitAccount(account)
    account.kv.invalidate()
    await account.kv.ensure()
    return ok({ action, revision: account.kv.revision })
  }
  if (action === 'rebuild-index') {
    await commitAccount(account)
    await account.kv.rebuildIndex()
    return ok({ action, revision: account.kv.revision })
  }
  return fail('Unknown action.')
})
