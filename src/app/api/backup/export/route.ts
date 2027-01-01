import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, resolveCredential } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/backup/export (?collection=) — full database export as a flat
 * "<collection>.<key>" → value map (PRD Backup: "Export and restore complete
 * database spaces"). Feed the shape to POST /api/backup/import.
 */

async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const collection = req.nextUrl.searchParams.get('collection') ?? undefined
  const { exportData } = await import('@/lib/kv')
  const data = await exportData(cred.cred.user, collection)
  return uok({ exportedAt: new Date().toISOString(), collection: collection ?? null, records: Object.keys(data ?? {}).length, data })
}

export const GET = withAccount(GET_handler)
