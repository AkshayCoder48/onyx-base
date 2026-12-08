import { NextRequest } from 'next/server'
import { authenticateOrRespond } from '@/lib/auth'
import { v7Ok } from '@/lib/v7'
import { fetchAccountIndex, isV8Entry, isV6Entry, isV7Entry } from '@/lib/telegram'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET /api/v8/poll — the V8 Fusion realtime change-feed.
 *
 * The dashboard calls this every ~2.5s with If-None-Match; the endpoint
 * resolves the account's CURRENT durable rev from the pinned index (the pin
 * read is micro-cached per instance, so an idle poll costs near zero) and
 * answers 304 (empty body) while nothing changed. ANY change — a write on
 * this instance, a write on another serverless instance, an operation made
 * through the Telegram bot — bumps the pin and flips this endpoint to 200,
 * which the client uses to invalidate its queries and refetch.
 *
 * This replaces the socket.io mini-service dependency for realtime UI sync:
 * it is serverless-native, works on every deployment target, and never
 * reports "degraded" when a sidecar isn't running.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const idx = await fetchAccountIndex(undefined, undefined, undefined, { fresh: false }).catch(() => null)
  const entry = idx?.accounts?.[user.userId]
  // The durable rev of the account: for V8 the pin entry messageId moves on
  // every collection-file rewrite / core change; for legacy V4/V6/V7 the
  // entry messageId moves on every manifest / sync-doc pin. Either way it is
  // the single monotone "something changed" token.
  const rev = entry?.messageId ?? 0
  // NOTE: no timestamp in the payload — the ETag must be stable while the
  // durable rev is unchanged, or every poll would be a 200 (defeating the
  // whole change-feed design). The rev IS the change signal.
  const payload = {
    rev,
    userId: user.userId,
    format: isV8Entry(entry) ? 8 : isV7Entry(entry) ? 7 : isV6Entry(entry) ? 6 : entry ? 4 : 0,
  }

  const ifNoneMatch = req.headers.get('if-none-match')
  // ETag/304 decision via v7Ok — cheap change-feed semantics with the SAME
  // wire shape every other authenticated GET uses.
  return v7Ok(payload, ifNoneMatch)
}
