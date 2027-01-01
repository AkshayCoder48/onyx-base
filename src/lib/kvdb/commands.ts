/** Redis-style command surface over a KVStore (no Redis atomicity guarantees). */
import type { Change, KVStore } from './engine'

export interface Backend {
  peek(key: string): { key: string; value: unknown; expiresAt: number } | undefined
  all(): { key: string }[]
  commit(changes: Change[]): Promise<void> | void
}

export function engineBackend(kv: KVStore): Backend {
  return { peek: (k) => kv.peek(k), all: () => kv.all(), commit: (c) => kv.commit(c) }
}

export const COMMANDS = ['GET', 'SET', 'UPDATE', 'UPSERT', 'DELETE', 'EXISTS', 'KEYS', 'SCAN', 'MGET', 'MSET', 'MDELETE', 'INCREMENT', 'DECREMENT', 'EXPIRE', 'TTL', 'FLUSH', 'NAMESPACES'] as const

export interface CommandInput {
  cmd: string
  namespace?: string
  key?: string
  keys?: string[]
  value?: unknown
  entries?: Record<string, unknown>
  by?: number
  ttl?: number
  pattern?: string
  cursor?: number
  count?: number
}

export class CommandError extends Error {}

const PREFIX = 'rec:'

export async function execute(kv: Backend, input: CommandInput): Promise<unknown> {
  const cmd = String(input.cmd || '').toUpperCase()
  const ns = input.namespace || 'default'
  if (!/^[\w.-]{1,64}$/.test(ns)) throw new CommandError('Invalid namespace.')
  const full = (k: unknown) => {
    if (typeof k !== 'string' || !k || k.length > 512) throw new CommandError('A key (1-512 chars) is required.')
    return `${PREFIX}${ns}:${k}`
  }
  const expiry = () => (input.ttl && input.ttl > 0 ? Date.now() + input.ttl * 1000 : 0)
  const inNs = () => kv.all().filter((e) => e.key.startsWith(`${PREFIX}${ns}:`)).map((e) => e.key.slice(PREFIX.length + ns.length + 1)).sort()
  const match = (keys: string[]) => {
    if (!input.pattern) return keys
    const re = new RegExp('^' + input.pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')
    return keys.filter((k) => re.test(k))
  }
  const need = <T>(v: T | undefined, name: string): T => {
    if (v === undefined) throw new CommandError(`"${name}" is required.`)
    return v
  }

  const set = async (changes: Change[]) => kv.commit(changes)

  switch (cmd) {
    case 'GET':
      return kv.peek(full(input.key))?.value ?? null
    case 'EXISTS':
      return !!kv.peek(full(input.key))
    case 'MGET':
      return need(input.keys, 'keys').map((k) => kv.peek(full(k))?.value ?? null)
    case 'SET':
    case 'UPSERT':
    case 'UPDATE': {
      const k = full(input.key)
      if (cmd === 'UPDATE' && !kv.peek(k)) return false
      await set([{ key: k, value: need(input.value, 'value'), expiresAt: expiry() }])
      return true
    }
    case 'MSET': {
      const e = Object.entries(need(input.entries, 'entries'))
      await set(e.map(([k, v]) => ({ key: full(k), value: v, expiresAt: expiry() })))
      return e.length
    }
    case 'DELETE':
    case 'MDELETE': {
      const keys = (cmd === 'DELETE' ? [input.key] : need(input.keys, 'keys')).map(full).filter((k) => kv.peek(k))
      await set(keys.map((key) => ({ key })))
      return keys.length
    }
    case 'INCREMENT':
    case 'DECREMENT': {
      const k = full(input.key)
      const cur = kv.peek(k)
      const n = Number(cur?.value ?? 0)
      if (!Number.isFinite(n)) throw new CommandError('Value is not a number.')
      const out = n + (input.by ?? 1) * (cmd === 'INCREMENT' ? 1 : -1)
      await set([{ key: k, value: out, expiresAt: cur?.expiresAt }])
      return out
    }
    case 'EXPIRE': {
      const cur = kv.peek(full(input.key))
      if (!cur) return false
      need(input.ttl, 'ttl')
      await set([{ key: cur.key, value: cur.value, expiresAt: expiry() }])
      return true
    }
    case 'TTL': {
      const cur = kv.peek(full(input.key))
      if (!cur) return -2
      return cur.expiresAt ? Math.ceil((cur.expiresAt - Date.now()) / 1000) : -1
    }
    case 'KEYS':
      return match(inNs())
    case 'SCAN': {
      const keys = match(inNs())
      const cursor = input.cursor ?? 0
      const count = Math.min(input.count ?? 100, 1000)
      return { keys: keys.slice(cursor, cursor + count), cursor: cursor + count < keys.length ? cursor + count : 0 }
    }
    case 'FLUSH': {
      const keys = inNs().map(full)
      await set(keys.map((key) => ({ key })))
      return keys.length
    }
    case 'NAMESPACES':
      return [...new Set(kv.all().filter((e) => e.key.startsWith(PREFIX)).map((e) => e.key.split(':')[1]))]
    default:
      throw new CommandError(`Unknown command. Supported: ${COMMANDS.join(', ')}`)
  }
}
