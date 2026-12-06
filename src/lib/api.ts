'use client'

import { useOnyxBase } from '@/lib/store'

/**
 * Post-mutation read-your-writes: after ANY successful mutation, GETs issued
 * within the next 3 seconds carry `fresh=1`, which makes the server do a
 * REAL durable-tip check (bypassing the pin micro-cache) before answering.
 * Without this, the UI's immediate refetch after a create could land on a
 * different (stale) serverless instance and REGRESS the optimistic update —
 * the "created it and it vanished" bug.
 */
let lastMutationAt = 0

function markMutation(): void {
  lastMutationAt = Date.now()
}

function shouldForceFresh(method: string): boolean {
  return method === 'GET' && Date.now() - lastMutationAt < 3000
}

function withFreshParam(path: string): string {
  if (!path.includes('?')) return `${path}?fresh=1`
  return path.includes('fresh=') ? path : `${path}&fresh=1`
}

/** Typed fetch wrapper that auto-injects the Bearer API key. */
export async function api<T = unknown>(
  path: string,
  opts: RequestInit & { apiKey?: string } = {},
): Promise<T> {
  const apiKey = opts.apiKey ?? null
  const headers = new Headers(opts.headers)
  if (opts.body) headers.set('Content-Type', 'application/json')
  if (apiKey) headers.set('Authorization', `Bearer ${apiKey}`)

  const method = (opts.method || 'GET').toUpperCase()
  const url = method === 'GET' && shouldForceFresh(method) ? withFreshParam(path) : path
  const res = await fetch(url, { ...opts, headers })
  if (method !== 'GET' && res.ok) markMutation()
  // A bare 304 should never surface here (the browser HTTP cache serves the
  // cached body transparently on revalidation) — but if one slips through
  // (exotic proxies, manual revalidation), treat it as an error so TanStack
  // Query keeps the previous data instead of poisoning the cache with `{}`.
  if (res.status === 304) {
    throw new Error('Not modified (304) — cached copy is still current')
  }
  const text = await res.text()
  const data = text ? safeJson(text) : null

  if (!res.ok) {
    let message = `Request failed (${res.status})`
    if (data && typeof data === 'object' && 'error' in data) {
      const errVal = (data as Record<string, unknown>).error
      message = typeof errVal === 'string' ? errVal : String(errVal)
    }
    throw new Error(message)
  }
  return (data as { ok?: boolean } & T) ?? ({} as T)
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** Convenience hook returning an authorized `api()` caller bound to the session. */
export function useApi() {
  const apiKey = useOnyxBase((s) => s.apiKey)
  return <T = unknown>(path: string, opts: RequestInit = {}) => api<T>(path, { ...opts, apiKey: apiKey ?? undefined })
}

/* ----- typed response shapes ----- */

export interface RecordView {
  key: string
  value: unknown
  valueType: string
  collection: string
  updatedAt: string
  createdAt: string
}

export interface ApiKeyView {
  id: string
  name: string
  key: string
  createdAt: string
  lastUsedAt: string | null
  revoked: boolean
  /** v3: empty = full access (backward compat). */
  scopes: import('@/lib/data-store').ApiKeyScope[]
  /** v3: ISO timestamp, null = never expires. */
  expiresAt: string | null
  /** v3: empty = all collections. */
  collectionAllowList: string[]
  /** Legacy field (the SQLite tables workspace was removed) — still sent by
   *  the server for old keys; inert. Kept in the type for wire accuracy. */
  tableAllowList: string[]
  /** v3: null/0 = unlimited. */
  rateLimitPerMin: number | null
  /** v3: null/0 = unlimited. */
  rateLimitMbPerDay: number | null
}

export interface CollectionView {
  id: string
  name: string
  records: number
  createdAt: string
}

export interface FileView {
  id: string
  fileId: string
  fileName: string
  mimeType: string
  size: number
  /** Which Telegram backend holds the file — 'server' (operator's env bot) or 'custom' (user's own bot). */
  storageMode: 'server' | 'custom'
  label: string | null
  isPublic: boolean
  downloads: number
  /** Epoch-ms of the most recent "Revoke link" action (null if never revoked). */
  linkRevokedAt: number | null
  createdAt: string
  updatedAt: string
  downloadUrl: string
}

export interface ShareTokenView {
  id: string
  /** V3: prefix only (tokens are hashed at rest); legacy field kept for compat. */
  token?: string
  tokenPrefix?: string
  scope?: 'key' | 'collection' | 'account'
  collection: string
  key: string
  mode: 'read' | 'write' | 'readwrite'
  permissions?: Record<string, boolean>
  label: string | null
  status?: 'active' | 'expired' | 'revoked'
  expiresAt: string | null
  rateLimitPerMin: number | null
  allowedOps: ('set' | 'incr' | 'append')[]
  maxValueLength: number | null
  incrMin: number | null
  incrMax: number | null
  ipAllowlist?: string[] | null
  createdAt: string
  lastUsedAt: string | null
  useCount?: number
  revoked: boolean
  revokedAt?: string | null
  readUrl: string
  writeUrl: string
}

export interface LogView {
  id: string
  action: string
  key: string | null
  detail: string | null
  source: string
  ip: string | null
  createdAt: string
}

export interface StatsView {
  records: number
  collections: number
  apiKeys: number
  logs: number
  storageBytes: number
  files?: number
  fileBytes?: number
  activityByDay: Record<string, number>
  activityByAction: Record<string, number>
}

export interface AnalyticsView {
  byCollection: { name: string; records: number }[]
  byType: { type: string; count: number }[]
  series: { day: string; count: number }[]
  topKeys: { key: string; count: number }[]
  totalEvents: number
}
