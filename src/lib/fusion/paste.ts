/**
 * V8 Fusion — Paste: text & code snippet sharing.
 *
 * Snippets are records in __paste__ with an optional public share slug.
 * Size-limited (PASTE_MAX_BYTES), optionally expiring (the existing lazy-TTL
 * sweep), public or private. Syntax highlighting is a viewer concern
 * (language tag is stored, rendering is client-side).
 */

import { createHash } from 'node:crypto'
import type { AuthenticatedUser } from '@/lib/auth'
import { FUSION_COLLECTIONS, getRecord, putRecord, listRecords, removeRecord, PASTE_MAX_BYTES, isPast, rid } from './records'

export interface PasteSnippet {
  id: string
  slug: string
  title: string
  language: string
  content: string
  /** SHA-256 of the content (integrity display). */
  contentSha: string
  isPublic: boolean
  createdAt: string
  updatedAt: string
  expiresAt: string | null
  views: number
}

const LANGS = new Set([
  'text', 'markdown', 'json', 'javascript', 'typescript', 'python', 'java', 'go', 'rust', 'c', 'cpp',
  'csharp', 'php', 'ruby', 'shell', 'sql', 'yaml', 'xml', 'html', 'css', 'graphql', 'dockerfile',
])

function slug(): string {
  return createHash('sha256').update(`${Math.random()}:${Date.now()}`).digest('base64url').slice(0, 10)
}

export function makePasteView(p: PasteSnippet) {
  return {
    id: p.id,
    slug: p.slug,
    title: p.title,
    language: p.language,
    isPublic: p.isPublic,
    contentSha: p.contentSha,
    bytes: Buffer.byteLength(p.content, 'utf-8'),
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    expiresAt: p.expiresAt,
    views: p.views,
    /** Content included only in owner reads / public view — not list responses. */
  }
}

export async function createPaste(
  user: AuthenticatedUser,
  opts: { title?: string; language?: string; content: string; isPublic?: boolean; ttlMinutes?: number | null },
): Promise<{ ok: true; paste: PasteSnippet } | { ok: false; error: string }> {
  const bytes = Buffer.byteLength(opts.content ?? '', 'utf-8')
  if (bytes === 0) return { ok: false, error: 'Snippet content is empty.' }
  if (bytes > PASTE_MAX_BYTES) {
    return { ok: false, error: `Paste is limited to ${Math.round(PASTE_MAX_BYTES / 1024)} KB — use Files for larger content.` }
  }
  const language = (opts.language ?? 'text').toLowerCase()
  if (!LANGS.has(language)) return { ok: false, error: `Unsupported language "${language}".` }
  const now = new Date().toISOString()
  const paste: PasteSnippet = {
    id: rid('pst'),
    slug: slug(),
    title: (opts.title ?? 'Untitled snippet').slice(0, 120),
    language,
    content: opts.content,
    contentSha: createHash('sha256').update(opts.content, 'utf-8').digest('hex'),
    isPublic: opts.isPublic !== false,
    createdAt: now,
    updatedAt: now,
    expiresAt:
      opts.ttlMinutes && opts.ttlMinutes > 0
        ? new Date(Date.now() + opts.ttlMinutes * 60_000).toISOString()
        : null,
    views: 0,
  }
  putRecord(user, FUSION_COLLECTIONS.paste, paste.id, paste)
  return { ok: true, paste }
}

export async function listPastes(user: AuthenticatedUser): Promise<Array<ReturnType<typeof makePasteView> & { id: string }>> {
  const rows = await listRecords<PasteSnippet>(user, FUSION_COLLECTIONS.paste)
  return rows
    .filter((r) => !isPast(r.value.expiresAt))
    .map((r) => r.value)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .map(makePasteView)
}

export async function getPaste(
  user: AuthenticatedUser,
  id: string,
): Promise<{ ok: true; paste: PasteSnippet } | { ok: false; error: string }> {
  const p = await getRecord<PasteSnippet>(user, FUSION_COLLECTIONS.paste, id)
  if (!p) return { ok: false, error: 'Snippet not found.' }
  if (isPast(p.expiresAt)) return { ok: false, error: 'This snippet has expired.' }
  return { ok: true, paste: p }
}

/** Public read by slug (no auth — only public, unexpired snippets). */
export async function getPublicPasteBySlug(
  slug: string,
): Promise<{ ok: true; paste: PasteSnippet } | { ok: false; error: string; status: number }> {
  // Slug lookup requires a scan of the collection; owner context is needed
  // so the public viewer route resolves the owner first. Callers pass the
  // owner's user; this helper is exported for the /share/paste/[slug] route.
  throw new Error('use findPublicPaste(user, slug)')
}

export async function findPublicPaste(
  user: AuthenticatedUser,
  slug: string,
): Promise<PasteSnippet | null> {
  const rows = await listRecords<PasteSnippet>(user, FUSION_COLLECTIONS.paste)
  const hit = rows.find((r) => r.value.slug === slug) ?? null
  if (!hit || !hit.value.isPublic || isPast(hit.value.expiresAt)) return null
  return hit.value
}

export async function updatePaste(
  user: AuthenticatedUser,
  id: string,
  opts: { title?: string; language?: string; content?: string; isPublic?: boolean; ttlMinutes?: number | null },
): Promise<{ ok: true; paste: PasteSnippet } | { ok: false; error: string }> {
  const p = await getRecord<PasteSnippet>(user, FUSION_COLLECTIONS.paste, id)
  if (!p) return { ok: false, error: 'Snippet not found.' }
  if (opts.content !== undefined) {
    const bytes = Buffer.byteLength(opts.content, 'utf-8')
    if (bytes === 0) return { ok: false, error: 'Snippet content is empty.' }
    if (bytes > PASTE_MAX_BYTES) return { ok: false, error: `Paste is limited to ${Math.round(PASTE_MAX_BYTES / 1024)} KB.` }
    p.content = opts.content
    p.contentSha = createHash('sha256').update(opts.content, 'utf-8').digest('hex')
  }
  if (opts.title !== undefined) p.title = opts.title.slice(0, 120)
  if (opts.language !== undefined) {
    if (!LANGS.has(opts.language.toLowerCase())) return { ok: false, error: `Unsupported language "${opts.language}".` }
    p.language = opts.language.toLowerCase()
  }
  if (opts.isPublic !== undefined) p.isPublic = opts.isPublic
  if (opts.ttlMinutes !== undefined) {
    p.expiresAt =
      opts.ttlMinutes && opts.ttlMinutes > 0
        ? new Date(Date.now() + opts.ttlMinutes * 60_000).toISOString()
        : null
  }
  p.updatedAt = new Date().toISOString()
  putRecord(user, FUSION_COLLECTIONS.paste, id, p)
  return { ok: true, paste: p }
}

export async function deletePaste(user: AuthenticatedUser, id: string): Promise<boolean> {
  return removeRecord(user, FUSION_COLLECTIONS.paste, id)
}
