// Drives the production server (started with the fake-telegram preload).
import assert from 'node:assert/strict'
const BASE = process.env.BASE || 'http://127.0.0.1:3111'
const req = async (path, { key, body, method, form, headers } = {}) => {
  const res = await fetch(path.startsWith('http') ? path : BASE + path, {
    method: method || (body || form ? 'POST' : 'GET'),
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: form || (body ? JSON.stringify(body) : undefined),
  })
  const text = await res.text()
  let json; try { json = JSON.parse(text) } catch {}
  return { status: res.status, json, text, headers: res.headers }
}
const login = async (phone) => {
  const a = await req('/api/auth/telegram/send-code', { body: { phone } })
  assert.equal(a.json.status, 'code_sent', a.text)
  const bad = await req('/api/auth/telegram/verify', { body: { flow: a.json.flow, code: '00000' } })
  assert.equal(bad.status, 400)
  const b = await req('/api/auth/telegram/verify', { body: { flow: a.json.flow, code: '11111' } })
  assert.equal(b.json.status, 'authorized', b.text)
  return b.json
}
let failures = 0
const step = async (name, fn) => { try { await fn(); console.log('ok  ', name) } catch (e) { failures++; console.log('FAIL', name, String(e.message).slice(0, 600)) } }
const local = (u) => u.replace(/^https?:\/\/[^/]+/, BASE)

let admin, user, key, file, share
await step('admin login by configured phone', async () => { admin = await login('+919000000001'); assert.equal(admin.isAdmin, true) })
await step('normal user is not admin', async () => { user = await login('+919000000777'); assert.equal(user.isAdmin, false); key = user.apiKey })
await step('2FA is requested', async () => {
  const a = await req('/api/auth/telegram/send-code', { body: { phone: '+919000002222' } })
  const b = await req('/api/auth/telegram/verify', { body: { flow: a.json.flow, code: '11111' } })
  assert.equal(b.json.status, 'password_required', b.text)
})
await step('whoami', async () => { const r = await req('/api/auth/whoami', { key }); assert.equal(r.status, 200, r.text) })
await step('bad key rejected', async () => { assert.equal((await req('/api/auth/whoami', { key: 'kv_live_nope' })).status, 401) })
await step('v10 KV set/get/incr', async () => {
  const s = await req('/api/v10/kv', { key, body: { cmd: 'SET', key: 'a', value: { n: 1 } } }); assert.equal(s.json.result, true, s.text)
  await req('/api/v10/kv', { key, body: { cmd: 'INCREMENT', key: 'c' } })
  const i = await req('/api/v10/kv', { key, body: { cmd: 'INCREMENT', key: 'c' } }); assert.equal(i.json.result, 2, i.text)
  const g = await req('/api/v10/kv', { key, body: { cmd: 'GET', key: 'a' } }); assert.deepEqual(g.json.result, { n: 1 }, g.text)
})
await step('existing /v1 set + get', async () => {
  const s = await req('/v1/set', { key, body: { key: 'greet', value: 'hello' } }); assert.ok(s.status < 300, s.text)
  const g = await req('/v1/get/greet', { key }); assert.match(g.text, /hello/)
  const d = await req('/v1/delete/greet', { key, method: 'DELETE' }); assert.ok(d.status < 300, d.text)
  assert.equal((await req('/v1/get/greet', { key })).status, 404)
})
await step('user isolation', async () => { const g = await req('/api/v10/kv', { key: admin.apiKey, body: { cmd: 'GET', key: 'a' } }); assert.equal(g.json.result, null, g.text) })
for (const p of ['/api/kv', '/api/keys', '/api/collections', '/api/dashboard/stats', '/api/dashboard/records', '/api/dashboard/collections', '/api/dashboard/api-keys', '/api/dashboard/logs', '/api/dashboard/analytics', '/api/dashboard/status', '/api/dashboard/share-tokens', '/api/webhooks', '/api/buckets', '/api/v1/tables', '/api/vault', '/api/recall/spaces', '/api/stats', '/api/backup/export', '/api/credentials', '/api/email/templates', '/v1/stats', '/v1/list', '/v1/export', '/v1/health', '/api/v8/poll', '/api/v10/sessions'])
  await step('GET ' + p, async () => { const r = await req(p, { key }); assert.equal(r.status, 200, r.status + ' ' + r.text) })
await step('file upload, public download, range', async () => {
  const form = new FormData(); form.append('file', new Blob(['0123456789'.repeat(1000)], { type: 'text/plain' }), 't.txt')
  const u = await req('/api/files', { key, form }); assert.ok(u.status < 300, u.text)
  const list = await req('/api/files', { key }); file = list.json.files[0]
  const d = await req('/f/' + file.fileId); assert.equal(d.status, 200, d.text.slice(0, 300)); assert.equal(d.text.length, 10000)
  const r = await req('/f/' + file.fileId, { headers: { Range: 'bytes=5-14' } }); assert.equal(r.text, '5678901234')
})
await step('file link revoke kills old URL', async () => {
  const r = await req(`/api/files/${file.id}/revoke`, { key, method: 'POST' }); assert.equal(r.status, 200, r.text)
  assert.equal((await req('/f/' + file.fileId)).status, 404)
  assert.equal((await req(local(r.json.proxyUrl))).status, 200)
})
await step('share token read without credentials', async () => {
  await req('/v1/set', { key, body: { key: 'pub', value: 'shared-value' } })
  const c = await req('/api/dashboard/share-tokens', { key, body: { name: 's', mode: 'read', scope: 'collection', collection: 'default' } })
  assert.ok(c.status < 300, c.text)
  share = c.json.token || c.json.shareToken?.token
  const r = await req('/v1/share/' + share + '?key=pub'); assert.equal(r.status, 200, r.text); assert.match(r.text, /shared-value/)
  assert.equal((await req('/api/auth/whoami', { key: 'kv_live_' + share.split('~')[1] })).status, 401, 'capability must not authenticate')
})
await step('admin console + privacy', async () => {
  const s = await req('/api/v10/admin', { key: admin.apiKey }); assert.equal(s.status, 200, s.text)
  const u = await req('/api/admin/users', { key: admin.apiKey }); assert.ok(u.json.users.length >= 2, u.text); assert.ok(!u.text.includes('shared-value'))
  assert.equal((await req('/api/v10/admin', { key })).status, 403)
})
await step('selftest', async () => { const r = await req('/api/v10/selftest', { key, method: 'POST' }); assert.equal(r.json.passed, true, r.text) })
await step('health', async () => { assert.equal((await req('/api/health')).status, 200) })
await step('suspend blocks user', async () => {
  const id = user.userId.replace('usr_', '')
  await req('/api/admin/users/' + id, { key: admin.apiKey, method: 'PATCH', body: { suspended: true } })
  assert.equal((await req('/api/auth/whoami', { key })).status, 403)
  await req('/api/admin/users/' + id, { key: admin.apiKey, method: 'PATCH', body: { suspended: false } })
})
await step('logout revokes dashboard key', async () => {
  const other = await login('+919000000555')
  await req('/api/auth/logout', { key: other.apiKey, method: 'POST' })
  assert.equal((await req('/api/auth/whoami', { key: other.apiKey })).status, 401)
})

;(await import('node:fs')).writeFileSync('/tmp/it-key', key || '')
await step('export -> import migration script round-trip', async () => {
  const { execFileSync } = await import('node:child_process')
  const target = await login('+919000000888')
  const out = execFileSync('node', ['scripts/migrate.mjs'], { env: { ...process.env, OLD_URL: BASE, OLD_KEY: key, NEW_URL: BASE, NEW_KEY: target.apiKey }, encoding: 'utf8' })
  assert.match(out, /Verified/)
})
await step('chunked upload', async () => {
  const size = 600_000, chunkSize = 262_144
  const bytes = Buffer.alloc(size, 'z'), chunkCount = Math.ceil(size / chunkSize)
  const init = await req('/api/files/upload/init', { key, body: { fileName: 'big.bin', size, chunkSize, mimeType: 'application/octet-stream' } })
  assert.equal(init.status, 200, init.text)
  const uploadId = init.json.uploadId || init.json.data.uploadId
  const chunks = []
  for (let index = 0; index < chunkCount; index++) {
    const r = await req(`/api/files/upload/chunk?uploadId=${uploadId}&index=${index}&chunkCount=${chunkCount}&chunkSize=${chunkSize}&size=${size}`, { key, method: 'POST', form: bytes.subarray(index * chunkSize, (index + 1) * chunkSize), headers: { 'Content-Type': 'application/octet-stream' } })
    assert.equal(r.status, 200, r.text)
    chunks.push({ index, messageId: r.json.messageId, fileId: r.json.fileId, bytes: r.json.bytes })
  }
  const done = await req('/api/files/upload/complete', { key, body: { uploadId, fileName: 'big.bin', size, chunkSize, chunkCount, mimeType: 'application/octet-stream', chunks } })
  assert.ok(done.status < 300, done.text)
  const list = await req('/api/files', { key })
  const f = list.json.files.find((x) => x.fileName === 'big.bin')
  const d = await req('/f/' + f.fileId)
  assert.equal(d.text.length, size)
  const del = await req('/api/files/' + f.id, { key, method: 'DELETE' }); assert.equal(del.status, 200, del.text)
  assert.equal((await req('/f/' + f.fileId)).status, 404)
})
await step('webhook, table, vault, backup writes', async () => {
  for (const [p, body] of [
    ['/api/v1/tables', { name: 'people' }],
    ['/api/v1/tables/people/rows', { data: { name: 'x' } }],
    ['/api/v1/backups', {}],
    ['/api/buckets', { name: 'imgs' }],
  ]) { const r = await req(p, { key, body }); assert.ok(r.status < 300, p + ' ' + r.text) }
  const b = await req('/api/v1/backups', { key })
  const id = (b.json.backups || b.json.data?.backups || b.json.data)[0].id
  const r = await req(`/api/v1/backups/${id}/restore`, { key, body: {} }); assert.ok(r.status < 300, r.text)
})
console.log(failures ? `${failures} FAILED` : 'ALL PASSED (with extra steps)')
await step('fusion file share link works anonymously', async () => {
  const list = await req('/api/files', { key })
  const c = await req('/api/fusion/share', { key, body: { action: 'create', targetKind: 'file', targetId: list.json.files[0].id, mode: 'read' } })
  assert.ok(c.status < 300, c.text)
  const token = c.json.link?.token || c.json.token || c.json.data?.token || c.json.data?.link?.token
  const r = await req('/share/f/' + token); assert.equal(r.status, 200, r.text.slice(0, 300))
})
console.log(failures ? `${failures} FAILED` : 'ALL PASSED (final)')
