/**
 * AI API authentication — the PRD's model:
 *   - Anonymous requests allowed (the upstream providers are legitimately
 *     free + keyless — that is the point of FreeAIXYZ).
 *   - OnyxBase account keys / AI API keys accepted and usage-tracked.
 *   - Optional rate limiting for authenticated keys.
 *
 * This module ONLY resolves identity + policy; it never blocks a chat
 * completion unless an explicit key was presented AND that key is invalid
 * (a present-but-bad key is rejected rather than silently anonymous).
 */

import type { NextRequest } from 'next/server'
import { findUserByApiKey, createApiKey, listApiKeys, revokeApiKey, updateApiKey } from '@/lib/data-store'
import { authenticate } from '@/lib/auth'

export interface AiAuthResult {
  /** 'anonymous' (allowed — keyless upstreams) | 'account' */
  mode: 'anonymous' | 'account'
  /** Null when anonymous. */
  dbUserId: string | null
  userId: string | null
  keyName: string | null
  keyId: string | null
  /** Per-key rate limit (req/min); null = none. */
  rateLimitPerMin: number | null
}

/** Resolve the AI auth for a request. A PRESENT-but-invalid key is rejected
 * (returns invalid) rather than silently degrading to anonymous. */
export async function resolveAiAuth(req: NextRequest): Promise<AiAuthResult & { invalid?: boolean }> {
  const header = req.headers.get('authorization') ?? req.headers.get('x-api-key') ?? ''
  const token = header.replace(/^Bearer\s+/i, '').trim()
  if (!token) {
    return { mode: 'anonymous', dbUserId: null, userId: null, keyName: null, keyId: null, rateLimitPerMin: null }
  }
  try {
    const authed = await authenticate(`Bearer ${token}`)
    if (authed) {
      return {
        mode: 'account',
        dbUserId: authed.dbUserId,
        userId: authed.userId,
        keyName: authed.apiKeyName,
        keyId: authed.apiKeyId,
        rateLimitPerMin: null,
      }
    }
  } catch {
    // fall through to the invalid-key rejection
  }
  return {
    mode: 'anonymous',
    dbUserId: null,
    userId: null,
    keyName: null,
    keyId: null,
    rateLimitPerMin: null,
    invalid: true,
  }
}

/** Simple in-process rate limiter (per key, per minute). */
const buckets = new Map<string, { tokens: number; at: number }>()

export function checkRate(keyId: string, perMin: number): boolean {
  const now = Date.now()
  const b = buckets.get(keyId) ?? { tokens: perMin, at: now }
  const refill = Math.floor((now - b.at) / (60_000 / perMin))
  if (refill > 0) {
    b.tokens = Math.min(perMin, b.tokens + refill)
    b.at = now
  }
  if (b.tokens <= 0) {
    buckets.set(keyId, b)
    return false
  }
  b.tokens--
  buckets.set(keyId, b)
  return true
}

export { createApiKey, listApiKeys, revokeApiKey, updateApiKey, findUserByApiKey }
