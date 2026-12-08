/**
 * OnyxBase — Error Explorer store (PRD §3: "Error Explorer — detailed API
 * error logs").
 *
 * A durable per-account error log in the `__errors__` system collection:
 * every error the flat /api/* surface returns is ALSO recorded here
 * (write-behind, best-effort — never blocks the error response) so a
 * developer can browse, filter, and debug by request ID — the exact ID the
 * client already received in the error envelope.
 */

import type { AuthenticatedUser } from '@/lib/auth'

export const ERR_COLLECTION = '__errors__'

export interface ApiErrorEntry {
  requestId: string
  code: string
  message: string
  status: number
  method?: string | null
  path?: string | null
  operation?: string | null
  ip?: string | null
  at: string
}

/** Record an API error for the Error Explorer (fire-and-forget; never throws). */
export async function recordError(user: AuthenticatedUser, entry: ApiErrorEntry): Promise<void> {
  try {
    const { setKey } = await import('@/lib/kv')
    const key = `err:${entry.at}-${Math.random().toString(36).slice(2, 8)}`
    await setKey(user, { key, collection: ERR_COLLECTION, json: entry, tags: ['error'] })
  } catch {
    /* error logging is best-effort by design */
  }
}
