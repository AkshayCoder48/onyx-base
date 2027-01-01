import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { importRecords } from '@/lib/kv'

export const runtime = 'nodejs'
// maxDuration 60: the durability gates (20-25s server-side caps over the
// Telegram sync) must be allowed to COMPLETE. With the platform default
// (10-15s) Vercel aborted mid-gate requests (500/FUNCTION_INVOCATION_TIMEOUT),
// the client re-POSTed, and a single SET amplified into a minute-plus of
// retries. 60s is the Hobby-plan ceiling; the gates themselves stay bounded
// at 20-25s so the function normally returns in 2-4s.
export const maxDuration = 60

const MAX_RECORDS = 5000

/**
 * POST /api/dashboard/records/import
 * Body: { "records": [{ "key", "value", "collection"? }] }
 * Bulk-upserts records with a SINGLE manifest sync (one pin) for the whole
 * batch — per-key syncs would throttle Telegram's same-chat pin limit.
 * Idempotent: safe to retry the batch when durable=false.
 */
async function POST_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const body = await req.json().catch(() => null)
  if (!body || !Array.isArray(body.records)) {
    return fail('`records` (array) is required.', 400)
  }
  if (body.records.length === 0) return fail('`records` is empty.', 400)
  if (body.records.length > MAX_RECORDS) {
    return fail(`Too many records (max ${MAX_RECORDS} per batch).`, 400)
  }
  for (const r of body.records) {
    if (!r || typeof r.key !== 'string' || !r.key.trim()) {
      return fail('Every record needs a non-empty string `key`.', 400)
    }
    if (r.value === undefined) {
      return fail(`Record "${r.key}" is missing \`value\`.`, 400)
    }
  }

  const result = await importRecords(
    user,
    body.records.map(
      (r: {
        key: string
        collection?: string
        value: unknown
        valueRef?: { fileId: string; messageId?: number; bytes?: number }
        valueType?: string
      }) => ({
        key: r.key.trim(),
        collection: typeof r.collection === 'string' && r.collection ? r.collection : 'default',
        json: r.value,
        valueRef:
          r.valueRef && typeof r.valueRef.fileId === 'string' && r.valueRef.fileId
            ? {
                fileId: r.valueRef.fileId,
                messageId: typeof r.valueRef.messageId === 'number' ? r.valueRef.messageId : undefined,
                bytes: typeof r.valueRef.bytes === 'number' ? r.valueRef.bytes : undefined,
              }
            : undefined,
        valueType: typeof r.valueType === 'string' && r.valueType ? r.valueType : undefined,
      }),
    ),
    'dashboard',
  )
  return ok(result)
}

export const POST = withAccount(POST_handler)
