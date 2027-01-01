import test from 'node:test'
import assert from 'node:assert/strict'
import { KVStore } from '../src/lib/kvdb/engine'
import { engineBackend, execute } from '../src/lib/kvdb/commands'
import { MemoryChat } from './memory-transport'

const open = async (chat: MemoryChat) => {
  const kv = new KVStore(chat, 0)
  await kv.ensure()
  return kv
}

test('commands persist and survive a cold reload', async () => {
  const chat = new MemoryChat()
  const kv = await open(chat)
  const run = (cmd: string, extra: object = {}) => execute(engineBackend(kv), { cmd, ...extra })
  await run('SET', { key: 'a', value: { n: 1 } })
  await run('SET', { key: 'c', value: 5 })
  assert.equal(await run('INCREMENT', { key: 'c' }), 6)
  assert.equal(await run('DECREMENT', { key: 'c', by: 2 }), 4)
  await run('MSET', { entries: { x: 1, y: 2 } })
  assert.deepEqual(await run('MGET', { keys: ['x', 'y', 'zz'] }), [1, 2, null])
  assert.equal(await run('UPDATE', { key: 'missing', value: 1 }), false)
  const cold = await open(chat)
  assert.deepEqual(cold.peek('rec:default:a')?.value, { n: 1 })
  assert.equal(cold.peek('rec:default:c')?.value, 4)
  assert.equal(await run('DELETE', { key: 'a' }), 1)
  assert.equal((await open(chat)).peek('rec:default:a'), undefined)
  assert.equal(await run('FLUSH'), 3)
})

test('updates edit the same message instead of creating duplicates', async () => {
  const chat = new MemoryChat()
  const kv = await open(chat)
  for (let i = 0; i < 5; i++) await kv.commit([{ key: 'k', value: i }])
  assert.equal(chat.msgs.size, 2) // one record + one index
})

test('batch writes are packed; deleting from a pack leaves no stale copy', async () => {
  const chat = new MemoryChat()
  const kv = await open(chat)
  await kv.commit(Array.from({ length: 100 }, (_, i) => ({ key: `k${i}`, value: i })))
  assert.equal(chat.msgs.size, 2)
  await kv.commit([{ key: 'k5' }])
  await kv.rebuildIndex()
  const cold = await open(chat)
  assert.equal(cold.all().length, 99)
  assert.equal(cold.peek('k5'), undefined)
})

test('large values go to documents and read back', async () => {
  const chat = new MemoryChat()
  const kv = await open(chat)
  await kv.commit([{ key: 'big', value: 'x'.repeat(100_000) }])
  assert.equal(((await open(chat)).peek('big')?.value as string).length, 100_000)
})

test('lost index is rebuilt from record messages', async () => {
  const chat = new MemoryChat()
  const kv = await open(chat)
  await kv.commit([{ key: 'a', value: 1 }])
  for (const [id, m] of chat.msgs) if (m.text.startsWith('#onyxidx')) chat.msgs.delete(id)
  assert.equal((await open(chat)).peek('a')?.value, 1)
})

test('failed index write is not reported as success, and the orphan record is recovered', async () => {
  const chat = new MemoryChat()
  const kv = await open(chat)
  await kv.commit([{ key: 'a', value: 1 }])
  chat.failOn = 'editDoc'
  await assert.rejects(kv.commit([{ key: 'b', value: 2 }]))
  chat.failOn = null
  assert.equal((await open(chat)).peek('b')?.value, 2)
})

test('another instance sees new writes; cached reads make no requests', async () => {
  const chat = new MemoryChat()
  const a = await open(chat)
  await a.commit([{ key: 'a', value: 1 }])
  const b = await open(chat)
  await a.commit([{ key: 'a', value: 2 }])
  await b.ensure(true)
  assert.equal(b.peek('a')?.value, 2)
  const cached = new KVStore(chat, 60_000)
  await cached.ensure()
  const before = JSON.stringify(chat.calls)
  await cached.ensure()
  cached.peek('a')
  assert.equal(JSON.stringify(chat.calls), before)
})

test('TTL and EXPIRE', async () => {
  const kv = await open(new MemoryChat())
  const run = (cmd: string, extra: object = {}) => execute(engineBackend(kv), { cmd, ...extra })
  await run('SET', { key: 't', value: 1 })
  assert.equal(await run('TTL', { key: 't' }), -1)
  await run('EXPIRE', { key: 't', ttl: 100 })
  assert.ok((await run('TTL', { key: 't' })) as number > 90)
  await kv.commit([{ key: 'gone', value: 1, expiresAt: Date.now() - 1 }])
  assert.equal(kv.peek('gone'), undefined)
})
