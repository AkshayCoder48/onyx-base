/* Test-only preload: replaces GramJS network calls with a file-backed fake Telegram. */
const path = require('path')
const fs = require('fs')
const crypto = require('crypto')
const root = path.join(process.cwd(), 'node_modules', 'telegram')
const { TelegramClient, Api } = require(path.join(root, 'index.js'))
const { AuthKey } = require(path.join(root, 'crypto/AuthKey.js'))
const bigInt = require(path.join(process.cwd(), 'node_modules', 'big-integer'))

const FILE = process.env.FAKE_TG_FILE || '/tmp/fake-telegram.json'
const load = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return { auth: {}, phones: {}, chats: {} } } }
const save = (db) => fs.writeFileSync(FILE, JSON.stringify(db))
const fail = (errorMessage) => { const e = new Error(errorMessage); e.errorMessage = errorMessage; throw e }
const keyId = (c) => crypto.createHash('sha256').update(c.session.getAuthKey().getKey()).digest('hex')
const P = TelegramClient.prototype
Object.defineProperty(P, 'connected', { get() { return !!this._fakeUp }, configurable: true })
P.connect = async function () {
  if (!this.session.getAuthKey()?.getKey()) {
    const k = new AuthKey()
    await k.setKey(crypto.randomBytes(256))
    this.session.setDC(2, '127.0.0.1', 443)
    this.session.setAuthKey(k)
  }
  this._fakeUp = true
  return true
}
P.destroy = async function () { this._fakeUp = false }
const user = (c) => { const db = load(); const u = db.auth[keyId(c)]; if (!u) fail('AUTH_KEY_UNREGISTERED'); return u }
P.getMe = async function () { const u = user(this); return { id: bigInt(u.id), phone: u.phone.slice(1), firstName: 'User' + u.phone.slice(-4), lastName: '', username: null } }
P.invoke = async function (req) {
  const db = load()
  switch (req.className) {
    case 'auth.SendCode': db.phones[keyId(this)] = req.phoneNumber; save(db); return { phoneCodeHash: 'hash', type: { className: 'auth.SentCodeTypeApp', length: 5 } }
    case 'auth.SignIn': {
      if (req.phoneCode !== '11111') fail('PHONE_CODE_INVALID')
      if (req.phoneNumber.endsWith('2222')) fail('SESSION_PASSWORD_NEEDED')
      const u = { id: req.phoneNumber.slice(-9), phone: req.phoneNumber }
      db.auth[keyId(this)] = u; save(db)
      return { className: 'auth.Authorization', user: { id: bigInt(u.id) } }
    }
    case 'auth.LogOut': delete db.auth[keyId(this)]; save(db); return {}
    case 'account.GetAuthorizations': return { authorizations: [] }
    default: fail('UNSUPPORTED_' + req.className)
  }
}
const chat = (db, c) => (db.chats[user(c).id] ??= { next: 1, msgs: {} })
const toMessage = (uid, id, m) => new Api.Message({
  id, peerId: new Api.PeerUser({ userId: bigInt(uid) }), date: 0, message: m.text,
  media: m.data === undefined ? undefined : new Api.MessageMediaDocument({ document: new Api.Document({ id: bigInt(id), accessHash: bigInt(0), fileReference: Buffer.alloc(0), date: 0, mimeType: 'application/octet-stream', size: bigInt(Buffer.from(m.data, 'base64').length), dcId: 2, attributes: [] }) }),
})
const add = (c, m) => { const db = load(); const ch = chat(db, c); const id = ch.next++; ch.msgs[id] = m; save(db); return toMessage(user(c).id, id, m) }
P.sendMessage = async function (_p, { message }) { return add(this, { text: message }) }
P.sendFile = async function (_p, { file, caption }) { return add(this, { text: caption, data: file.buffer.toString('base64') }) }
P.editMessage = async function (_p, { message, text, file }) {
  const db = load(); const m = chat(db, this).msgs[message]
  if (!m) fail('MESSAGE_ID_INVALID')
  m.text = text; if (file) m.data = file.buffer.toString('base64'); save(db); return toMessage(user(this).id, message, m)
}
P.getMessages = async function (_p, o) {
  const db = load(); const uid = user(this).id; const msgs = chat(db, this).msgs
  if (o.ids) return o.ids.map((id) => (msgs[id] ? toMessage(uid, id, msgs[id]) : undefined))
  let ids = Object.keys(msgs).map(Number).sort((a, b) => b - a)
  if (o.filter) ids = ids.filter((i) => msgs[i].pinned)
  if (o.search) ids = ids.filter((i) => msgs[i].text.startsWith(o.search) && (!o.offsetId || i < o.offsetId))
  if (o.minId !== undefined) ids = ids.filter((i) => i > o.minId)
  return ids.slice(0, o.limit || 100).map((i) => toMessage(uid, i, msgs[i]))
}
P.pinMessage = async function (_p, id) { const db = load(); chat(db, this).msgs[id].pinned = true; save(db) }
P.deleteMessages = async function (_p, ids) { const db = load(); const ch = chat(db, this); ids.forEach((i) => delete ch.msgs[i]); save(db) }
const bytes = (c, id) => Buffer.from(chat(load(), c).msgs[id].data, 'base64')
P.downloadMedia = async function (m) { return bytes(this, m.id) }
P.iterDownload = async function* ({ file, offset, requestSize }) { const o = Number(offset); yield bytes(this, Number(file.document.id)).subarray(o, o + requestSize) }
