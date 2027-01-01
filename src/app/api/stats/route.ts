import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/stats — database + storage statistics (PRD §4.7):
 * records, collections, files, bytes, api keys, share tokens, spaces,
 * 7-day activity. Everything live from the account's own engine.
 */
async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { getStats, listShareTokens, listApiKeys, listCollections } = await import('@/lib/data-store')
  const stats = getStats(cred.cred.user.dbUserId) as {
    records: number; collections: number; apiKeys: number; logs: number
    storageBytes: number; files: number; fileBytes: number
    activityByDay: Record<string, number>; activityByAction: Record<string, number>
  }
  const cols = listCollections(cred.cred.user.dbUserId)
  const tokens = listShareTokens(cred.cred.user.dbUserId)
  const keys = listApiKeys(cred.cred.user.dbUserId)
  const spaceNames = new Set(cols.filter((c) => c.name.includes('__')).map((c) => c.name.split('__')[0]))
  return uok({
    records: stats.records,
    collections: stats.collections,
    spaces: spaceNames.size + (cols.some((c) => !c.name.includes('__')) ? 1 : 0),
    files: stats.files,
    fileBytes: stats.fileBytes,
    storageBytes: stats.storageBytes,
    apiKeys: keys.filter((k) => !k.revoked).length,
    shareTokens: tokens.filter((t) => !t.revoked).length,
    activity: stats.activityByDay,
    activityByAction: stats.activityByAction,
    collectionsDetail: cols.map((c) => ({ name: c.name, records: c.records })),
  })
}

export const GET = withAccount(GET_handler)
