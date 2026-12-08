import { uok } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/backup — backup capability note. Export: /api/backup/export.
 * Import: /api/backup/import. Snapshots: /api/snapshots.
 */

export async function GET() {
  return uok({
    backup: {
      export: 'GET /api/backup/export (?collection= for one collection) — flat "<collection>.<key>" map.',
      import: 'POST /api/backup/import { data } — upsert, ≤1000 records/call, one merged manifest sync.',
      snapshots: 'GET|POST /api/snapshots (+ /{id}/download, /{id}/restore) — manual snapshot lifecycle.',
    },
  })
}
