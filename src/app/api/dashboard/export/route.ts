import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { exportData } from '@/lib/kv'
import { logAction } from '@/lib/kv'

export const runtime = 'nodejs'

/** GET /api/dashboard/export?collection= — download the full database as JSON. */
async function GET_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const collection = req.nextUrl.searchParams.get('collection') || undefined
  const data = await exportData(user, collection)
  await logAction(user, 'export', undefined, collection ? `collection=${collection}` : 'all', 'dashboard')
  

  return new Response(JSON.stringify(data, null, 2), {
    headers: {
      'Content-Type': 'application/json',
      'Content-Disposition': `attachment; filename="cloudkv-export-${Date.now()}.json"`,
    },
  })
}

export const GET = withAccount(GET_handler)
