/**
 * OnyxBase unified developer API core (PRD: "OnyxBase — Unified API &
 * Developer Ecosystem").
 *
 * ONE flat namespace under /api/*, ONE auth system that accepts either
 * an API key or a share token on every endpoint, and ONE response
 * envelope everywhere.
 *
 * Security rules baked in from the pre-launch security audit:
 *   - Every route checks a credential server-side before touching data.
 *   - Every record access is ownership-checked (resolved user's own
 *     store; share tokens are additionally permission-checked).
 *   - Share tokens NEVER bypass their assigned permissions: public ≠ write.
 *   - Payload sizes are validated server-side on every write.
 *   - Revoked/expired credentials stop working immediately.
 */

import { NextRequest } from 'next/server'
import { authenticate, type AuthenticatedUser } from '@/lib/auth'
import {
  resolveShareToken,
  shareTokenAllows,
  type ShareTokenPermission,
  type ShareTokenRecord,
} from '@/lib/data-store'

// ───────────────────────────────────────────────────────────────────────────
// Response envelope (PRD §10)
// ───────────────────────────────────────────────────────────────────────────

export interface UnifiedMeta {
  requestId: string
  [k: string]: unknown
}

export function requestId(): string {
  return 'req_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
}

/** PRD success envelope: { success: true, data, meta: { requestId } }. */
export function uok(data: object | unknown[] | string | number | boolean | null = {}, status = 200, meta: UnifiedMeta = { requestId: requestId() }): Response {
  const body = JSON.stringify({ success: true, data, meta })
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Request-Id': String(meta.requestId ?? '') },
  })
}

/** PRD error envelope: { success: false, error: { code, message }, meta }. */
export function uerr(code: string, message: string, status: number, meta: UnifiedMeta = { requestId: requestId() }): Response {
  const body = JSON.stringify({ success: false, error: { code, message }, meta })
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Request-Id': String(meta.requestId ?? '') },
  })
}

/**
 * uerrx — uerr() + Error Explorer recording (PRD §3 "Error Explorer").
 *
 * The same envelope as uerr() but ALSO writes a durable error entry for the
 * account (code, message, status, method, path, request ID) so developers
 * can browse API error logs at /api/errors. Recording is fire-and-forget —
 * the response is returned immediately either way.
 */
export async function uerrx(
  cred: UnifiedCredential,
  req: NextRequest | Request,
  code: string,
  message: string,
  status: number,
): Promise<Response> {
  const meta: UnifiedMeta = { requestId: requestId() }
  const url = new URL(req.url)
  fireAndForget(cred, {
    requestId: String(meta.requestId),
    code,
    message,
    status,
    method: req.method,
    path: url.pathname + url.search,
    at: new Date().toISOString(),
  })
  return uerr(code, message, status, meta)
}

/** Record an error for the Error Explorer without building a response. */
export function fireAndForget(cred: UnifiedCredential, entry: {
  requestId: string; code: string; message: string; status: number
  method?: string | null; path?: string | null; operation?: string | null; at: string
}): void {
  import('@/lib/error-log')
    .then(({ recordError }) => recordError(cred.user, entry))
    .catch(() => { /* best-effort by design */ })
}

// ───────────────────────────────────────────────────────────────────────────
// Universal credential resolution (PRD §3: API keys AND share tokens)
// ───────────────────────────────────────────────────────────────────────────

export type UnifiedPermission = 'read' | 'write' | 'delete' | 'files' | 'admin'

export interface UnifiedCredential {
  /** The resolved user whose data is accessed (owner of the key/token). */
  user: AuthenticatedUser
  kind: 'api-key' | 'share-token'
  /** Share-token record when kind === 'share-token'. */
  shareToken?: ShareTokenRecord
  /** The credential's permission set (PRD: tokens never bypass permissions). */
  permissions: Set<UnifiedPermission>
  /** Non-empty → only these collections are reachable. */
  collectionAllowList: string[] | null
  /**
   * Collections marked PUBLIC via /api/access (PRD Access Rules). An
   * account-scoped read-only share token is narrowed to exactly these;
   * null on the API-key path (owner credentials are fully scoped already).
   */
  publicCollections: string[] | null
}

const SCOPE_TO_PERMISSION: Record<string, UnifiedPermission> = {
  read: 'read',
  write: 'write',
  delete: 'delete',
  files: 'files',
  tables: 'read',
  collections: 'write',
  export: 'read',
}

/**
 * Resolve the credential from EITHER auth channel (PRD §3):
 *   1. `Authorization: Bearer <api key>` (kv_live_… / onyxbase_…)
 *   2. `Authorization: Bearer <share token>` (stok_…)  ← share tokens
 *      are ALSO accepted as Bearer credentials (PRD example shows exactly
 *      this: "Authorization: Bearer YOUR_SHARE_TOKEN")
 *   3. `X-Share-Token: <share token>` (legacy header, still honored)
 *
 * The resolved credential carries permissions + collection scoping so every
 * endpoint enforces them uniformly. Share tokens can NEVER grant more than
 * their recorded permissions — `read` public access never means write.
 */
export async function resolveCredential(
  req: NextRequest | Request,
  needed: UnifiedPermission,
): Promise<{ ok: true; cred: UnifiedCredential } | { ok: false; res: Response }> {
  const authHeader = req.headers.get('authorization')
  const shareHeader = req.headers.get('x-share-token')
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || '0.0.0.0'

  // ── Path 1+2: Bearer credential (API key OR share token) ──────────────
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim()

    // Try API key first (cheap local path).
    const user = await authenticate(authHeader).catch(() => null)
    if (user) {
      const { findApiKeyRecord } = await import('@/lib/data-store')
      const rec = findApiKeyRecord(token)
      const permissions = new Set<UnifiedPermission>()
      const scopes = rec?.scopes ?? [] // empty = full access (backward compat)
      if (scopes.length === 0) {
        permissions.add('read'); permissions.add('write'); permissions.add('delete'); permissions.add('files')
      } else {
        for (const s of scopes) {
          const p = SCOPE_TO_PERMISSION[s]
          if (p) permissions.add(p)
        }
      }
      if (user.isAdmin) permissions.add('admin')
      const allowList: string[] = Array.isArray(rec?.collectionAllowList) ? rec!.collectionAllowList as string[] : []
      const cred: UnifiedCredential = {
        user,
        kind: 'api-key',
        permissions,
        collectionAllowList: allowList.length ? allowList : null,
        publicCollections: null,
      }
      if (!cred.permissions.has(needed)) {
        return { ok: false, res: uerr('PERMISSION_DENIED', `This API key does not grant "${needed}".`, 403) }
      }
      return { ok: true, cred }
    }

    // Not an API key → try share token (PRD: share tokens as Bearer).
    const r = await resolveShareToken(token, ip, needed as ShareTokenPermission)
    if (r.ok) {
      const { findUserByDbId } = await import('@/lib/data-store')
      const owner = findUserByDbId(r.record.userId)
      if (!owner) return { ok: false, res: uerr('TOKEN_OWNER_GONE', 'The token owner no longer exists.', 404) }
      const permissions = new Set<UnifiedPermission>()
      if (r.record.permissions.read) permissions.add('read')
      if (r.record.permissions.write) permissions.add('write')
      if (r.record.permissions.write) permissions.add('delete') // write tokens may delete what they write
      const scope2col: Record<string, string[] | null> = { key: [r.record.collection], collection: [r.record.collection], account: null }
      // Access Rules (PRD §4): an account-scoped READ-only share token is
      // narrowed to PUBLIC collections — private ones stay owner-only.
      // Scoped tokens keep their explicit single-collection grant (granting a
      // collection explicitly is an owner decision, private or not).
      let effectiveAllow = scope2col[r.record.scope] ?? null
      let publicCollections: string[] | null = null
      if (effectiveAllow === null && needed === 'read' && !r.record.permissions.write) {
        publicCollections = await loadPublicCollections(r.record.userId).catch(() => [])
        effectiveAllow = publicCollections
      }
      const cred: UnifiedCredential = {
        user: { userId: owner.userId, dbUserId: r.record.userId, apiKeyId: 'share-token', apiKeyName: `share-token:${r.record.tokenPrefix}`, isAdmin: false },
        kind: 'share-token',
        shareToken: r.record,
        permissions,
        collectionAllowList: effectiveAllow,
        publicCollections,
      }
      // Explicit permission re-check (defense in depth — resolveShareToken
      // already checked, but the audit demands every route re-verify).
      if (!cred.permissions.has(needed)) {
        return { ok: false, res: uerr('PERMISSION_DENIED', `This share token does not grant "${needed}".`, 403) }
      }
      return { ok: true, cred }
    }

    // Not an API key. If the credential LOOKS like a share token
    // (stok_… prefix), surface the token's own failure honestly (403
    // permission / 410 expired / 404 revoked) instead of a generic 401.
    if (token.startsWith('st_') || token.startsWith('stok_')) {
      const probe = await resolveShareToken(token, ip, 'read')
      if (probe.ok) {
        return { ok: false, res: uerr('PERMISSION_DENIED', `This share token does not grant "${needed}".`, 403) }
      }
      return { ok: false, res: uerr('AUTHENTICATION_FAILED', probe.reason, probe.status) }
    }
    return { ok: false, res: uerr('AUTHENTICATION_FAILED', 'Provide a valid API key or share token as the Bearer credential (or X-Share-Token header).', 401) }
  }

  // ── Path 3: X-Share-Token header ──────────────────────────────────────
  if (shareHeader) {
    const r = await resolveShareToken(shareHeader, ip, needed as ShareTokenPermission)
    if (!r.ok) return { ok: false, res: uerr('AUTHENTICATION_FAILED', r.reason, r.status) }
    const { findUserByDbId } = await import('@/lib/data-store')
    const owner = findUserByDbId(r.record.userId)
    if (!owner) return { ok: false, res: uerr('TOKEN_OWNER_GONE', 'The token owner no longer exists.', 404) }
    const permissions = new Set<UnifiedPermission>()
    if (r.record.permissions.read) permissions.add('read')
    if (r.record.permissions.write) permissions.add('write')
    if (r.record.permissions.write) permissions.add('delete')
    const scope2col: Record<string, string[] | null> = { key: [r.record.collection], collection: [r.record.collection], account: null }
    // Access Rules: account-scoped READ-only share tokens read PUBLIC
    // collections only (see the Bearer path above for the rationale).
    let effectiveAllow = scope2col[r.record.scope] ?? null
    let publicCollections: string[] | null = null
    if (effectiveAllow === null && needed === 'read' && !r.record.permissions.write) {
      publicCollections = await loadPublicCollections(r.record.userId).catch(() => [])
      effectiveAllow = publicCollections
    }
    const cred: UnifiedCredential = {
      user: { userId: owner.userId, dbUserId: r.record.userId, apiKeyId: 'share-token', apiKeyName: `share-token:${r.record.tokenPrefix}`, isAdmin: false },
      kind: 'share-token',
      shareToken: r.record,
      permissions,
      collectionAllowList: effectiveAllow,
      publicCollections,
    }
    if (!cred.permissions.has(needed)) {
      return { ok: false, res: uerr('PERMISSION_DENIED', `This share token does not grant "${needed}".`, 403) }
    }
    return { ok: true, cred }
  }

  return { ok: false, res: uerr('AUTHENTICATION_REQUIRED', 'Authentication required: Authorization: Bearer <api key | share token>, or X-Share-Token: <share token>.', 401) }
}

/** Enforce the credential's collection allow-list on a target collection. */
/**
 * Access Rules loader: the owner's PUBLIC collections (from __access__).
 * Narrows account-scoped read-only share tokens to public reads. Best-effort
 * — on any failure the empty result means "no public collections", the safe
 * default (nothing extra becomes readable).
 */
async function loadPublicCollections(dbUserId: string): Promise<string[]> {
  const { findUserByDbId } = await import('@/lib/data-store')
  const owner = findUserByDbId(dbUserId)
  if (!owner) return []
  const { listKeys } = await import('@/lib/kv')
  const reader = { userId: owner.userId, dbUserId: owner.id, apiKeyId: 'system', apiKeyName: 'access-rules', isAdmin: false } as AuthenticatedUser
  const rules = await listKeys(reader, '__access__').catch(() => [])
  return rules
    .filter((r) => r.key.startsWith('acc:') && (r.value as { access?: string })?.access === 'public')
    .map((r) => r.key.slice(4))
}

export function checkCollectionAllowed(cred: UnifiedCredential, collection: string): string | null {
  if (cred.collectionAllowList && !cred.collectionAllowList.includes(collection)) {
    return `This credential can only access collections: ${cred.collectionAllowList.join(', ')}.`
  }
  return null
}

// ───────────────────────────────────────────────────────────────────────────
// Shared limits (PRD §8: honest, free — no invented quotas)
// ───────────────────────────────────────────────────────────────────────────

export const MAX_VALUE_BYTES = 256 * 1024 // single key value cap
export const MAX_BATCH_OPS = 100 // one batch request
export const MAX_BODY_BYTES = 1 * 1024 * 1024 // JSON body cap
export const MAX_LIST_LIMIT = 500 // pagination cap

export function valueTooLarge(v: unknown): boolean {
  return Buffer.byteLength(JSON.stringify(v) ?? '', 'utf-8') > MAX_VALUE_BYTES
}

/** Read the (space →) collection for a request: default 'default'. */
export function targetCollection(cred: UnifiedCredential, want: string | null | undefined, fallback = 'default'): { collection: string; err: Response | null } {
  const c = ((want ?? fallback) || 'default').toString().trim() || 'default'
  const deny = checkCollectionAllowed(cred, c)
  if (deny) return { collection: c, err: uerr('COLLECTION_FORBIDDEN', deny, 403) }
  return { collection: c, err: null }
}

export function jsonBody(req: Request): Promise<Record<string, unknown>> {
  return req.json().catch(() => ({})) as Promise<Record<string, unknown>>
}

export const noStoreHeaders: Record<string, string> = { 'Cache-Control': 'no-store' }
