/**
 * Request unit-of-work: load the caller's Saved Messages database, run the
 * service code against it, and commit BEFORE the response is returned.
 */
import { NextRequest } from 'next/server'
import { KVStore, type Change } from '@/lib/kvdb/engine'
import { connectionId, dropConnection, FloodWaitError, getConnection, savedMessagesTransport, SessionRevokedError } from '@/lib/mtproto/core'
import { requestContext, type AccountRef, type RequestContext } from '@/lib/mtproto/context'
import { findSealed, type Sealed } from '@/lib/mtproto/seal'
import { ensureUser, exportUserState, importUserState } from '@/lib/data-store'
import { getUser, isAdminPhone } from '@/lib/registry'

export interface Account extends AccountRef {
  kv: KVStore
  hydrated: number
  writers: number
  tail: Promise<void>
}

const g = globalThis as unknown as { __onyxAccounts?: Map<string, Account> }
const accounts = (g.__onyxAccounts ??= new Map<string, Account>())

export const cachedAccounts = () => accounts.size

export function openAccount(s: Pick<Sealed, 'dc' | 'authKey' | 'uid'>): Account {
  const id = connectionId(s.authKey)
  const conn = getConnection(s.dc, s.authKey)
  let a = accounts.get(id)
  if (!a || a.conn !== conn) {
    const transport = savedMessagesTransport(conn)
    a = { userId: `tg${s.uid}`, publicId: `usr_${s.uid}`, uid: s.uid, dc: s.dc, authKey: s.authKey, conn, transport, kv: new KVStore(transport), hydrated: -1, writers: 0, tail: Promise.resolve() }
    accounts.set(id, a)
    if (accounts.size > 200) accounts.delete(accounts.keys().next().value!)
  }
  return a
}

export function forgetAccount(a: Account) {
  accounts.delete(connectionId(a.authKey))
  dropConnection(a.authKey)
}

async function acquire(a: Account): Promise<() => void> {
  const previous = a.tail
  let release!: () => void
  a.tail = new Promise<void>((r) => (release = r))
  a.writers++
  await previous
  return () => {
    a.writers--
    release()
  }
}

const managed = (key: string) => key.startsWith('rec:') || key.startsWith('ds:')

function hydrate(a: Account) {
  if (a.hydrated !== a.kv.generation) {
    importUserState(a.userId, a.kv.all().filter((e) => managed(e.key)))
    a.hydrated = a.kv.generation
  }
}

/** Fields that change on every read and must not cause a Telegram write. */
const VOLATILE = new Set(['lastUsedAt', 'lastAccessAt', 'useCount', 'usageCount', 'downloads'])
const stable = (v: unknown) => JSON.stringify(v, (k, val) => (VOLATILE.has(k) ? undefined : val))

export async function commitAccount(a: Account): Promise<void> {
  const current = exportUserState(a.userId)
  const stored = a.kv.raw()
  const changes: Change[] = []
  for (const [key, e] of current) {
    const old = stored.get(key)
    if (!old || stable(old.value) !== stable(e.value)) changes.push({ key, value: structuredClone(e.value), expiresAt: e.expiresAt })
  }
  for (const key of stored.keys()) if (managed(key) && !current.has(key)) changes.push({ key })
  // activity logs piggy-back on real writes; they never trigger one
  if (changes.every((c) => c.key === 'ds:logs')) return
  const generation = a.kv.generation
  await a.kv.commit(changes)
  // commit() may have merged another instance's writes; re-hydrate next time
  if (a.kv.generation === generation) a.hydrated = generation
}

/** Run service code as this account, persisting everything it changed. */
export async function runAs<T>(a: Account, mutating: boolean, fn: (ctx: RequestContext) => Promise<T>): Promise<T> {
  const release = mutating ? await acquire(a) : null
  try {
    // never swap the working set under an in-flight writer
    if (release || a.writers === 0 || a.hydrated === -1) {
      await a.kv.ensure(mutating)
      hydrate(a)
    }
    const me = await a.conn.getMe()
    if (me.id !== a.uid) throw new SessionRevokedError()
    ensureUser(a.userId, a.publicId, `${me.firstName} ${me.lastName}`.trim() || me.username || a.publicId)
    const ctx: RequestContext = { account: a, isAdmin: isAdminPhone(me.phone), deferredDeletes: [] }
    let out: T
    try {
      out = await requestContext.run(ctx, () => fn(ctx))
      await commitAccount(a)
    } catch (e) {
      a.hydrated = -1 // discard unconfirmed changes
      a.kv.invalidate()
      throw e
    }
    if (ctx.deferredDeletes.length) await a.transport.del(ctx.deferredDeletes).catch(() => {})
    return out
  } finally {
    release?.()
  }
}

export function errorResponse(e: unknown): Response {
  const body = (error: string, code: string, status: number, headers?: Record<string, string>) => Response.json({ ok: false, success: false, error, code }, { status, headers })
  if (e instanceof SessionRevokedError) return body(e.message, 'session_revoked', 401)
  if (e instanceof FloodWaitError) return body(e.message, 'flood_wait', 429, { 'Retry-After': String(e.seconds) })
  console.error('[onyx] request failed:', e instanceof Error ? e.message : e)
  return body('Telegram storage is unreachable or the write was not confirmed. Nothing was reported as saved.', 'persistence_failed', 503)
}

/** Public-link routes: the resource in the URL decides whose data is used. */
const LINK_ROUTES = /^\/(v1\/share|v1\/write|share|f|dl)\//

function credentialOf(req: Request): Sealed | null {
  const url = decodeURIComponent(req.url)
  if (LINK_ROUTES.test(new URL(req.url).pathname)) return findSealed(url)
  return (
    findSealed(req.headers.get('authorization')) ??
    findSealed(req.headers.get('x-api-key')) ??
    findSealed(req.headers.get('x-share-token')) ??
    findSealed(url)
  )
}

/** Wrap a route handler. Anonymous requests pass straight through. */
export function withAccount<C>(handler: (req: NextRequest, ctx: C) => Response | Promise<Response>) {
  return async (req: NextRequest, ctx?: C): Promise<Response> => {
    if (requestContext.getStore()) return handler(req, ctx as C) // nested route aliases
    let credential: Sealed | null = null
    try {
      credential = credentialOf(req)
    } catch {
      /* malformed URL encoding: treat as anonymous */
    }
    if (!credential || credential.t === 'f') return handler(req, ctx as C)
    try {
      if ((await getUser(credential.uid))?.suspended) {
        return Response.json({ ok: false, error: 'This account has been suspended by the administrator.', code: 'suspended' }, { status: 403 })
      }
      const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method)
      return await runAs(openAccount(credential), mutating, async () => handler(req, ctx as C))
    } catch (e) {
      return errorResponse(e)
    }
  }
}
