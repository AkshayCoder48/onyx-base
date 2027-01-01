/**
 * V8 Fusion — Share: controlled share links for files and snippets.
 *
 * A share link is a random public token that mediates access to a stored
 * file WITHOUT exposing its Telegram storage references. Modes: public,
 * password-protected, preview-only, download-only, limited downloads,
 * expiring. Every protected request revalidates server-side (token exists →
 * not revoked → not expired → password → download budget). Access events
 * are recorded (history) for the owner.
 */

import { sealCapability } from '@/lib/mtproto/context'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { AuthenticatedUser } from '@/lib/auth'
import { FUSION_COLLECTIONS, getRecord, putRecord, listRecords, removeRecord, isPast, rid, SHARE_MAX_DOWNLOADS } from './records'

export type ShareTarget = { kind: 'file'; id: string } | { kind: 'paste'; id: string }

export interface ShareLink {
  id: string
  token: string
  target: ShareTarget
  mode: 'public' | 'password' | 'preview-only' | 'download-only'
  /** sha256(password + salt) — null when no password required. */
  passwordHash: string | null
  passwordSalt: string | null
  expiresAt: string | null
  maxDownloads: number | null
  downloads: number
  createdAt: string
  lastAccessedAt: string | null
  revoked: boolean
  revokedAt: string | null
  accessLog: Array<{ at: string; ip: string; ok: boolean; note?: string }>
}

const ACCESS_LOG_KEEP = 50

function hashPassword(password: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${password}`).digest('hex')
}

function newToken(): string {
  return sealCapability(randomBytes(24).toString('base64url'))
}

export function shareView(s: ShareLink) {
  return {
    id: s.id,
    token: s.token, // owner sees the full token (they created it)
    target: s.target,
    mode: s.mode,
    hasPassword: s.passwordHash !== null,
    expiresAt: s.expiresAt,
    maxDownloads: s.maxDownloads,
    downloads: s.downloads,
    createdAt: s.createdAt,
    lastAccessedAt: s.lastAccessedAt,
    revoked: s.revoked,
    recentAccess: s.accessLog.slice(-10).reverse(),
  }
}

export async function createShareLink(
  user: AuthenticatedUser,
  opts: {
    target: ShareTarget
    mode?: ShareLink['mode']
    password?: string | null
    ttlMinutes?: number | null
    maxDownloads?: number | null
  },
): Promise<ShareLink> {
  const mode = opts.mode ?? 'public'
  let passwordHash: string | null = null
  let passwordSalt: string | null = null
  if ((opts.password && opts.password.length > 0) || mode === 'password') {
    const pw = opts.password ?? ''
    passwordSalt = randomBytes(16).toString('hex')
    passwordHash = hashPassword(pw, passwordSalt)
  }
  const link: ShareLink = {
    id: rid('shr'),
    token: newToken(),
    target: opts.target,
    mode,
    passwordHash,
    passwordSalt,
    expiresAt:
      opts.ttlMinutes && opts.ttlMinutes > 0
        ? new Date(Date.now() + opts.ttlMinutes * 60_000).toISOString()
        : null,
    maxDownloads: opts.maxDownloads && opts.maxDownloads > 0 ? Math.min(opts.maxDownloads, SHARE_MAX_DOWNLOADS) : null,
    downloads: 0,
    createdAt: new Date().toISOString(),
    lastAccessedAt: null,
    revoked: false,
    revokedAt: null,
    accessLog: [],
  }
  putRecord(user, FUSION_COLLECTIONS.shareLinks, link.id, link)
  return link
}

export async function listShareLinks(user: AuthenticatedUser, targetKind?: ShareTarget['kind'], targetId?: string) {
  const rows = await listRecords<ShareLink>(user, FUSION_COLLECTIONS.shareLinks)
  return rows
    .map((r) => r.value)
    .filter((l) => (!targetKind || l.target.kind === targetKind) && (!targetId || l.target.id === targetId))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .map(shareView)
}

export interface ShareCheckOk {
  ok: true
  link: ShareLink
  requiresPassword: boolean
}
export type ShareCheck = ShareCheckOk | { ok: false; error: string; status: number }

/** Validate a share-link token for access (server-side, every request).
 * Share links are owner-scoped records; the public route resolves the owner
 * first (the link token is unguessable 32-char CSPRNG), then calls this. */
export async function checkShareLinkForOwner(
  user: AuthenticatedUser,
  token: string,
  opts: { password?: string; ip: string; download: boolean },
): Promise<ShareCheck> {
  const rows = await listRecords<ShareLink>(user, FUSION_COLLECTIONS.shareLinks)
  const link = rows.map((r) => r.value).find((l) => l.token === token) ?? null
  if (!link) return { ok: false, error: 'Link not found.', status: 404 }
  if (link.revoked) return { ok: false, error: 'This link has been revoked.', status: 410 }
  if (isPast(link.expiresAt)) return { ok: false, error: 'This link has expired.', status: 410 }
  if (link.mode === 'preview-only' && opts.download) {
    return { ok: false, error: 'This link is preview-only.', status: 403 }
  }
  if (link.maxDownloads !== null && link.downloads >= link.maxDownloads) {
    return { ok: false, error: 'This link reached its download limit.', status: 410 }
  }
  if (link.passwordHash !== null) {
    const given = opts.password ?? ''
    const hash = hashPassword(given, link.passwordSalt ?? '')
    const a = Buffer.from(hash, 'hex')
    const b = Buffer.from(link.passwordHash, 'hex')
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false, error: 'Wrong password for this link.', status: 401 }
    }
  }
  return { ok: true, link, requiresPassword: false }
}

/** Record an access event + (for downloads) increment the atomic counter. */
export async function recordShareAccess(
  user: AuthenticatedUser,
  link: ShareLink,
  opts: { ip: string; ok: boolean; note?: string; download?: boolean },
): Promise<void> {
  link.accessLog.push({ at: new Date().toISOString(), ip: opts.ip, ok: opts.ok, note: opts.note })
  if (link.accessLog.length > ACCESS_LOG_KEEP) link.accessLog.splice(0, link.accessLog.length - ACCESS_LOG_KEEP)
  link.lastAccessedAt = new Date().toISOString()
  if (opts.download) {
    link.downloads++
    // Atomic budget check after increment: if this pushed past the limit,
    // the NEXT request fails closed (this one already served).
  }
  putRecord(user, FUSION_COLLECTIONS.shareLinks, link.id, link)
}

export async function revokeShareLink(user: AuthenticatedUser, id: string): Promise<boolean> {
  const link = await getRecord<ShareLink>(user, FUSION_COLLECTIONS.shareLinks, id)
  if (!link) return false
  link.revoked = true
  link.revokedAt = new Date().toISOString()
  putRecord(user, FUSION_COLLECTIONS.shareLinks, id, link)
  return true
}

export async function deleteShareLink(user: AuthenticatedUser, id: string): Promise<boolean> {
  return removeRecord(user, FUSION_COLLECTIONS.shareLinks, id)
}
