/** Per-request Telegram account context. */
import { AsyncLocalStorage } from 'node:async_hooks'
import crypto from 'node:crypto'
import type { Connection } from './core'
import type { Transport } from './transport'
import { CAP_SEPARATOR, KEY_PREFIX, seal } from './seal'

export interface AccountRef {
  /** data-store user id */
  userId: string
  publicId: string
  /** Telegram user id */
  uid: string
  dc: number
  authKey: Buffer
  conn: Connection
  transport: Transport
}

export interface RequestContext {
  account: AccountRef
  isAdmin: boolean
  /** messages to delete only after the metadata commit succeeded */
  deferredDeletes: number[]
}

const g = globalThis as unknown as { __onyxCtx?: AsyncLocalStorage<RequestContext> }
export const requestContext = (g.__onyxCtx ??= new AsyncLocalStorage<RequestContext>())

export function currentContext(): RequestContext {
  const c = requestContext.getStore()
  if (!c) throw new Error('No signed-in Telegram account for this operation.')
  return c
}

export function sealApiKey(): string {
  const { account } = currentContext()
  return KEY_PREFIX + seal({ t: 'k', dc: account.dc, authKey: account.authKey, uid: account.uid, exp: 0, extra: crypto.randomBytes(12).toString('hex') })
}

/** Append a non-authenticating capability so public links can locate the owner's data. */
export function sealCapability(id: string): string {
  const { account } = currentContext()
  return id + CAP_SEPARATOR + seal({ t: 'c', dc: account.dc, authKey: account.authKey, uid: account.uid, exp: 0, extra: '' })
}
