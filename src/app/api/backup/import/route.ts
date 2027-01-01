import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, uerr, resolveCredential, jsonBody } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * POST /api/backup/import { data: { "<collection>.<key>": value } }
 *   — accepts EXACTLY the shape GET /api/backup/export produces. Upserts
 *     every record in ONE merged manifest sync (importRecords batches the
 *     pin). (PRD: "Import database data".)
 */

async function POST_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'write')
  if (!cred.ok) return cred.res
  const body = await jsonBody(req)
  const data = (body.data ?? body) as Record<string, unknown>
  if (!data || typeof data !== 'object' || Array.isArray(data)) return uerr('VALIDATION_ERROR', 'Body must carry `data` (the export document).', 400)
  const entries = Object.entries(data)
  if (entries.length === 0) return uerr('VALIDATION_ERROR', '`data` is empty — nothing to import.', 400)
  if (entries.length > 1000) return uerr('VALIDATION_ERROR', 'Imports are capped at 1000 records per call — split the export.', 400)

  const { importRecords } = await import('@/lib/kv')
  const inputs = entries.map(([fullKey, value]) => {
    const dot = fullKey.indexOf('.')
    const collection = dot === -1 ? 'default' : fullKey.slice(0, dot)
    const key = dot === -1 ? fullKey : fullKey.slice(dot + 1)
    return { key, collection, json: value }
  })
  const r = await importRecords(cred.cred.user, inputs, 'backup-import')
  return uok({ imported: r.imported, requested: inputs.length, durable: r.durable, mode: 'upsert — existing keys are overwritten, others untouched' }, 201)
}

export const POST = withAccount(POST_handler)
