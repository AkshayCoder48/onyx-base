/**
 * OnyxBase JavaScript SDK — a thin wrapper over the unified REST API.
 * Zero dependencies, ESM + CJS compatible. Node 18+, Bun, Deno, browsers.
 *
 * Usage:
 *   import { OnyxBase } from './onyxbase.mjs'
 *   const onyx = new OnyxBase({ apiKey: process.env.ONYX_KEY, baseUrl: 'https://your-deployment/api' })
 *   await onyx.spaces.create({ name: 'my-app' })
 *   await onyx.keys.set('user_42', { name: 'Alex' }, { collection: 'my-app__users' })
 *   const user = await onyx.keys.get('user_42', { collection: 'my-app__users' })
 */

const DEFAULT_BASE = (typeof location !== 'undefined' ? location.origin : 'http://localhost:3000') + '/api'

export class OnyxBase {
  /**
   * @param {object} opts
   * @param {string} opts.apiKey        API key (kv_live_…) OR share token (stok_…)
   * @param {string} [opts.baseUrl]     e.g. https://onyx.example.com/api
   * @param {string} [opts.shareToken]  alternative credential (same auth as apiKey)
   */
  constructor({ apiKey, shareToken, baseUrl } = {}) {
    const credential = apiKey ?? shareToken
    if (!credential) throw new Error('OnyxBase: apiKey (or shareToken) is required')
    this.baseUrl = (baseUrl ?? DEFAULT_BASE).replace(/\/$/, '')
    this.credential = credential
    this.share = apiKey ? null : true
  }

  /** @private */
  async _req(method, path, body, extraHeaders) {
    const headers = { ...(extraHeaders ?? {}) }
    if (body !== undefined && !(body instanceof FormData)) headers['Content-Type'] = 'application/json'
    if (this.share) headers['X-Share-Token'] = this.credential
    else headers['Authorization'] = `Bearer ${this.credential}`
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    })
    if (res.status === 204) return { ok: true, data: null }
    const json = await res.json().catch(() => ({}))
    if (!res.ok || json.success === false) {
      const err = new Error(json?.error?.message ?? `OnyxBase request failed (${res.status})`)
      err.code = json?.error?.code ?? 'HTTP_' + res.status
      err.status = res.status
      err.requestId = json?.meta?.requestId
      throw err
    }
    return { ok: true, data: json.data ?? json, meta: json.meta, raw: json }
  }

  /** GET /api/info — public discovery document. */
  async info() { return this._req('GET', '/info') }

  // ── Spaces ────────────────────────────────────────────────────────────────
  get spaces() {
    const self = this
    return {
      /** List spaces. */
      async list() { return self._req('GET', '/spaces') },
      /** Create { name, description? }. */
      async create({ name, description }) { return self._req('POST', '/spaces', { name, description }) },
      /** One space's detail. */
      async get(id) { return self._req('GET', `/spaces/${encodeURIComponent(id)}`) },
      /** Update { description }. */
      async update(id, { description }) { return self._req('PATCH', `/spaces/${encodeURIComponent(id)}`, { description }) },
      /** Delete (?purge=1 removes collections+records). */
      async remove(id, { purge } = {}) { return self._req('DELETE', `/spaces/${encodeURIComponent(id)}${purge ? '?purge=1' : ''}`) },
    }
  }

  // ── Collections ───────────────────────────────────────────────────────────
  get collections() {
    const self = this
    return {
      async list() { return self._req('GET', '/collections') },
      async create(name) { return self._req('POST', '/collections', { name }) },
      async get(name, { limit, offset, prefix } = {}) {
        const q = new URLSearchParams()
        if (limit) q.set('limit', String(limit))
        if (offset) q.set('offset', String(offset))
        if (prefix) q.set('prefix', prefix)
        return self._req('GET', `/collections/${encodeURIComponent(name)}${q.toString() ? '?' + q : ''}`)
      },
      async rename(name, newName) { return self._req('PATCH', `/collections/${encodeURIComponent(name)}`, { name: newName }) },
      async remove(name) { return self._req('DELETE', `/collections/${encodeURIComponent(name)}`) },
    }
  }

  // ── Keys ──────────────────────────────────────────────────────────────────
  get keys() {
    const self = this
    const q = (opts) => {
      const p = new URLSearchParams()
      const collection = opts?.collection ?? opts?.space
      if (collection) p.set('collection', collection)
      return p
    }
    return {
      /** Set (upsert). opts: { collection, mode, ttlMinutes, tags }. */
      async set(key, value, opts = {}) {
        return self._req('POST', '/keys', { key, value, ...opts })
      },
      /** Read one key. */
      async get(key, opts = {}) {
        return self._req('GET', `/keys/${encodeURIComponent(key)}?${q(opts)}`)
      },
      /** Full replace. */
      async put(key, value, opts = {}) {
        return self._req('PUT', `/keys/${encodeURIComponent(key)}?${q(opts)}`, { value, ttlMinutes: opts.ttlMinutes, tags: opts.tags })
      },
      /** Partial update: { merge } or { setPath, value }. */
      async patch(key, patch, opts = {}) {
        return self._req('PATCH', `/keys/${encodeURIComponent(key)}?${q(opts)}`, patch)
      },
      /** Delete. */
      async remove(key, opts = {}) {
        return self._req('DELETE', `/keys/${encodeURIComponent(key)}?${q(opts)}`)
      },
      /** Exists? (HEAD → boolean) */
      async exists(key, opts = {}) {
        const headers = opts?.shareToken ? { 'X-Share-Token': self.credential } : { Authorization: `Bearer ${self.credential}` }
        const res = await fetch(`${self.baseUrl}/keys/${encodeURIComponent(key)}?${q(opts)}`, { method: 'HEAD', headers })
        return res.status === 204
      },
      /** List keys ({ collection, prefix, limit, offset }). */
      async list(opts = {}) {
        const p = new URLSearchParams()
        if (opts.collection) p.set('collection', opts.collection)
        if (opts.prefix) p.set('prefix', opts.prefix)
        if (opts.limit) p.set('limit', String(opts.limit))
        if (opts.offset) p.set('offset', String(opts.offset))
        return self._req('GET', `/keys${p.toString() ? '?' + p : ''}`)
      },
      /** Bulk retrieve keys[]. */
      async mget(keysArr, opts = {}) { return self._req('POST', '/keys/mget', { keys: keysArr, collection: opts.collection }) },
      /** Bulk set entries[{ key, value, collection? }]. */
      async mset(entries) { return self._req('POST', '/keys/bulk', { entries }) },
    }
  }

  // ── Atomic / batch / query / search ───────────────────────────────────────
  /** Atomic ops. e.g. onyx.atomic.incr('views', { collection:'stats', by: 2 }) */
  get atomic() {
    const self = this
    return {
      async incr(key, opts = {}) { return self._req('POST', '/atomic', { op: 'incr', key, ...opts }) },
      async decr(key, opts = {}) { return self._req('POST', '/atomic', { op: 'decr', key, ...opts }) },
      async cas(key, expected, value, opts = {}) { return self._req('POST', '/atomic', { op: 'cas', key, expected, value, ...opts }) },
      async upsert(key, value, opts = {}) { return self._req('POST', '/atomic', { op: 'upsert', key, value, ...opts }) },
    }
  }

  /** Batch: { operations: [{ type:'set'|'del', key, value?, collection? }], atomic? }. */
  async batch(operations, opts = {}) { return this._req('POST', '/batch', { operations, ...opts }) }

  /** Query: { collection, where, orderBy, limit, offset, fields, prefix }. */
  async query(q) { return this._req('POST', '/query', q) }

  /** Search: { q, tag?, collection?, limit? }. */
  async search(q) { return this._req('POST', '/search', q) }

  // ── Files ────────────────────────────────────────────────────────────────
  get files() {
    const self = this
    return {
      async list() { return self._req('GET', '/files') },
      /** Upload: onyx.files.upload(fileBlobOrFile, { label, bucket }). */
      async upload(file, opts = {}) {
        const form = new FormData()
        form.append('file', file)
        if (opts.label) form.append('label', opts.label)
        if (opts.bucket) form.append('bucket', opts.bucket)
        if (opts.public !== undefined) form.append('public', String(opts.public))
        return self._req('POST', '/files', form)
      },
      /** Metadata. */
      async get(id) { return self._req('GET', `/files/${encodeURIComponent(id)}`) },
      /** Download bytes → Response (streamed). */
      async download(id, { asAttachment } = {}) {
        const headers = self.share ? { 'X-Share-Token': self.credential } : { Authorization: `Bearer ${self.credential}` }
        return fetch(`${self.baseUrl}/files/${encodeURIComponent(id)}?download=1${asAttachment ? '&as=attachment' : ''}`, { headers })
      },
      async remove(id) { return self._req('DELETE', `/files/${encodeURIComponent(id)}`) },
    }
  }

  // ── Tokens / API keys ─────────────────────────────────────────────────────
  get tokens() {
    const self = this
    return {
      async list() { return self._req('GET', '/tokens') },
      async create(opts) { return self._req('POST', '/tokens', opts) },
      async get(id) { return self._req('GET', `/tokens/${encodeURIComponent(id)}`) },
      async rotate(id) { return self._req('PATCH', `/tokens/${encodeURIComponent(id)}`, { rotate: true }) },
      async revoke(id) { return self._req('DELETE', `/tokens/${encodeURIComponent(id)}`) },
    }
  }

  get apiKeys() {
    const self = this
    return {
      async list() { return self._req('GET', '/apikeys') },
      async create(opts) { return self._req('POST', '/apikeys', opts) },
      async update(id, patch) { return self._req('PATCH', `/apikeys/${encodeURIComponent(id)}`, patch) },
      async revoke(id) { return self._req('DELETE', `/apikeys/${encodeURIComponent(id)}`) },
    }
  }

  // ── Cache / counters / appconfig ──────────────────────────────────────────
  get cache() {
    const self = this
    return {
      async list() { return self._req('GET', '/cache') },
      async set(name, key, value, ttlSeconds) { return self._req('PUT', '/cache', { name, key, value, ttlSeconds }) },
      async get(name, key) { return self._req('GET', `/cache/${encodeURIComponent(name)}/${encodeURIComponent(key)}`) },
      async evict(name, key) { return self._req('DELETE', `/cache/${encodeURIComponent(name)}/${encodeURIComponent(key)}`) },
      async increment(name, key, by) { return self._req('POST', '/cache/increment', { name, key, by }) },
    }
  }

  get counters() {
    const self = this
    return {
      async hit(name, event, by) { return self._req('POST', '/counters', { name, event, by }) },
      async list() { return self._req('GET', '/counters') },
      async get(name) { return self._req('GET', `/counters/${encodeURIComponent(name)}`) },
      async reset(name) { return self._req('DELETE', `/counters/${encodeURIComponent(name)}`) },
    }
  }

  get appConfig() {
    const self = this
    return {
      async list() { return self._req('GET', '/appconfig') },
      async set(key, value, description) { return self._req('POST', '/appconfig', { key, value, description }) },
      async get(key) { return self._req('GET', `/appconfig/${encodeURIComponent(key)}`) },
      async remove(key) { return self._req('DELETE', `/appconfig/${encodeURIComponent(key)}`) },
    }
  }

  // ── Stats / events / webhooks ─────────────────────────────────────────────
  async stats() { return this._req('GET', '/stats') }

  /**
   * Realtime change-feed (SSE). Returns an EventSource-like with `change`
   * events whenever anything in the account changes.
   * onyx.events(onChange => { … }, { collection })
   * Returns an unsubscribe function.
   */
  events(onChange, { collection } = {}) {
    const url = `${this.baseUrl}/events${collection ? '?collection=' + encodeURIComponent(collection) : ''}`
    // Browsers: native EventSource (credential via query-less header won't
    // work on EventSource — for browsers pass the key as a cookie/proxy;
    // Node/Bun: use fetch-based SSE).
    if (typeof EventSource !== 'undefined' && !this.share) {
      // EventSource can't set headers — signal the limitation honestly.
      console.warn('OnyxBase SDK: browser EventSource cannot send Authorization headers. Use `onyx.subscribeFetch()` for credentialed SSE in browsers.')
    }
    return this.subscribeFetch(url, onChange)
  }

  /** @private fetch-based SSE with the credential header (Node 18+/Bun/Deno). */
  subscribeFetch(url, onChange) {
    const headers = this.share ? { 'X-Share-Token': this.credential } : { Authorization: `Bearer ${this.credential}` }
    let stopped = false
    ;(async () => {
      try {
        const res = await fetch(url, { headers })
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buf = ''
        while (!stopped) {
          const { done, value } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          let idx
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, idx)
            buf = buf.slice(idx + 2)
            const evLine = frame.split('\n').find((l) => l.startsWith('event: '))
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '))
            if (evLine && dataLine) {
              const event = evLine.slice(7).trim()
              let data = null
              try { data = JSON.parse(dataLine.slice(6)) } catch { data = dataLine.slice(6) }
              if (event === 'change') onChange(data)
            }
          }
        }
      } catch (err) {
        if (!stopped) console.error('OnyxBase SSE error:', err)
      }
    })()
    return () => { stopped = true }
  }

  get webhooks() {
    const self = this
    return {
      async list(deliveries) { return self._req('GET', `/webhooks${deliveries ? '?deliveries=' + deliveries : ''}`) },
      async create(opts) { return self._req('POST', '/webhooks', opts) },
      async get(id) { return self._req('GET', `/webhooks/${encodeURIComponent(id)}`) },
      async update(id, patch) { return self._req('PATCH', `/webhooks/${encodeURIComponent(id)}`, patch) },
      async test(id) { return self._req('POST', `/webhooks/${encodeURIComponent(id)}`) },
      async remove(id) { return self._req('DELETE', `/webhooks/${encodeURIComponent(id)}`) },
    }
  }

  // ── AI gateway (OpenAI-compatible; anonymous also works) ─────────────────
  get ai() {
    const self = this
    return {
      async models() { return self._req('GET', '/ai/v1/models') },
      async chat({ model = 'onyx-astra', messages, stream = false, tools, temperature, max_tokens }) {
        const headers = { 'Content-Type': 'application/json', Accept: stream ? 'text/event-stream' : 'application/json' }
        if (!self.share) headers['Authorization'] = `Bearer ${self.credential}`
        const res = await fetch(`${self.baseUrl}/ai/v1/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ model, messages, stream, tools, temperature, max_tokens }),
        })
        return res
      },
      async image({ model = 'gpt-image-2', prompt, n, size }) {
        const r = await self._req('POST', '/ai/v1/images/generations', { model, prompt, n, size })
        return r
      },
    }
  }
}

export default OnyxBase
