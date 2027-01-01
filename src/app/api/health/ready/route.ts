import { isTelegramConfigured } from '@/lib/mtproto/files'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function GET() {
  const ready = isTelegramConfigured() && (process.env.ONYXBASE_SESSION_SECRET?.length ?? 0) >= 32
  return Response.json(
    { ok: ready, ready, missing: ['TELEGRAM_API_ID', 'TELEGRAM_API_HASH', 'ONYXBASE_SESSION_SECRET'].filter((k) => !process.env[k]) },
    { status: ready ? 200 : 503 },
  )
}
