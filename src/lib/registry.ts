/**
 * User registry + administrator recognition.
 *
 * There is no shared database. The registry lives in the ADMINISTRATOR's own
 * Saved Messages when ONYXBASE_REGISTRY_TOKEN is configured (the admin console
 * shows the value). Without it the registry is per server instance.
 * It stores identity metadata only — never sessions or user data.
 */
import { KVStore } from '@/lib/kvdb/engine'
import { getConnection, savedMessagesTransport } from '@/lib/mtproto/core'
import { unseal } from '@/lib/mtproto/seal'

export interface RegistryUser {
  uid: string
  name: string
  username: string | null
  phoneMasked: string
  suspended: boolean
  firstSeen: string
  lastSeen: string
}

export const normalizePhone = (p: string) => (p || '').replace(/\D/g, '')

export function isAdminPhone(phone: string): boolean {
  const admin = normalizePhone(process.env.ONYXBASE_ADMIN_PHONE || '')
  return admin.length >= 8 && normalizePhone(phone) === admin
}

const g = globalThis as unknown as { __onyxRegistry?: Map<string, RegistryUser>; __onyxRegistryKv?: KVStore }
const memory = (g.__onyxRegistry ??= new Map())

function persistent(): KVStore | null {
  const s = process.env.ONYXBASE_REGISTRY_TOKEN ? unseal(process.env.ONYXBASE_REGISTRY_TOKEN.split('~').pop()!) : null
  if (!s) return null
  return (g.__onyxRegistryKv ??= new KVStore(savedMessagesTransport(getConnection(s.dc, s.authKey)), 30_000))
}

export const registryIsPersistent = () => !!process.env.ONYXBASE_REGISTRY_TOKEN

export async function getUser(uid: string): Promise<RegistryUser | undefined> {
  const kv = persistent()
  if (!kv) return memory.get(uid)
  try {
    await kv.ensure()
    return kv.peek(`sys:user:${uid}`)?.value as RegistryUser | undefined
  } catch {
    return memory.get(uid) // registry outage must not lock users out of their own data
  }
}

export async function listUsers(): Promise<RegistryUser[]> {
  const kv = persistent()
  if (!kv) return [...memory.values()]
  await kv.ensure(true)
  return kv.all().filter((e) => e.key.startsWith('sys:user:')).map((e) => e.value as RegistryUser)
}

export async function saveUser(u: RegistryUser): Promise<void> {
  memory.set(u.uid, u)
  await persistent()?.commit([{ key: `sys:user:${u.uid}`, value: u }])
}

export async function noteSignIn(me: { id: string; firstName: string; lastName: string; username: string | null; phone: string }) {
  const prev = await getUser(me.id)
  const now = new Date().toISOString()
  await saveUser({
    uid: me.id,
    name: `${me.firstName} ${me.lastName}`.trim(),
    username: me.username,
    phoneMasked: me.phone.replace(/.(?=.{4})/g, '•'),
    suspended: prev?.suspended ?? false,
    firstSeen: prev?.firstSeen ?? now,
    lastSeen: now,
  }).catch((e) => console.error('[registry] save failed:', e.message))
}
