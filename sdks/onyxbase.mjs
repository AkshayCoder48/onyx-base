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

  // ── Functions (client-side execution ecosystem, PRD §4) ──────────────────
  get functions() {
    const self = this
    return {
      /** List function metadata (code via get()). */
      async list() { return self._req('GET', '/functions') },
      /** Create { name, code, description?, params?, permission? }. */
      async create(opts) { return self._req('POST', '/functions', opts) },
      /** One function: full code + version history. */
      async get(name) { return self._req('GET', `/functions/${encodeURIComponent(name)}`) },
      /** Save a NEW version { code, description? } (old version archived). */
      async saveVersion(name, { code, description }) { return self._req('PUT', `/functions/${encodeURIComponent(name)}`, { code, description }) },
      /** Update metadata { description?, permission?, params? }. */
      async update(name, patch) { return self._req('PATCH', `/functions/${encodeURIComponent(name)}`, patch) },
      /** Definition + invocation snippets (execution is client-side BY DESIGN). */
      async run(name, input) { return self._req('POST', `/functions/${encodeURIComponent(name)}/run`, input ?? {}) },
      /** Export one function as portable JSON. */
      async export(name) { return self._req('GET', `/functions/${encodeURIComponent(name)}/export`) },
      /** Import functions (single {name, code} or { functions: [...] }; ?force=1). */
      async import(functions, { force } = {}) {
        const body = Array.isArray(functions) ? { functions } : functions
        return self._req('POST', `/functions/import${force ? '?force=1' : ''}`, body)
      },
      /** Starter templates. */
      async templates() { return self._req('GET', '/functions/templates') },
      /** Delete the function + all archived versions. */
      async remove(name) { return self._req('DELETE', `/functions/${encodeURIComponent(name)}`) },
      /**
       * Fetch a function AND execute it IN THE BROWSER (PRD: functions run
       * client-side — no server compute). The code must export a default
       * async function; `this` is the SDK client (this.kv.get / this.kv.set …).
       */
      async execute(name, input = {}) {
        const fn = await self.functions.get(name)
        const code = fn.data?.function?.code ?? fn.function?.code
        if (!code) throw new Error(`OnyxBase: function "${name}" has no code`)
        const blob = new Blob([code], { type: 'text/javascript' })
        const url = URL.createObjectURL(blob)
        try {
          const mod = await import(url) // browser/Node 18+ dynamic import of blob URL
          const run = mod.default
          if (typeof run !== 'function') throw new Error('OnyxBase: function code must `export default async function run(input)`')
          return { ok: true, result: await run.call(self, input), executed: 'client-side' }
        } finally { URL.revokeObjectURL(url) }
      },
    }
  }

  // ── Vault (encrypted secrets, PRD §2) ────────────────────────────────────
  get vault() {
    const self = this
    return {
      /** List secrets (masked — names/groups only). */
      async list(group) { return self._req('GET', `/vault${group ? '?group=' + encodeURIComponent(group) : ''}`) },
      /** Seal { name, value, group? }. */
      async seal({ name, value, group }) { return self._req('POST', '/vault', { name, value, group }) },
      /** Reveal the decrypted value (authorized request only). */
      async reveal(name) { return self._req('GET', `/vault?reveal=${encodeURIComponent(name)}`) },
      /** Rotate { name, value, newName?, newGroup? }. */
      async rotate({ name, value, newName, newGroup }) { return self._req('PUT', '/vault', { name, value, newName, newGroup }) },
      /** Delete. */
      async remove(name) { return self._req('DELETE', `/vault?name=${encodeURIComponent(name)}`) },
    }
  }

  // ── Realtime (SSE subscriptions, PRD §2) ─────────────────────────────────
  /**
   * Subscribe to change events over SSE. Returns an async iterator of events
   * (hello, change) plus `close()`. Browser and Node 18+ (EventSource in
   * browsers; fetch-stream fallback handled by the caller in Node).
   */
  realtime({ collection, key, watch } = {}) {
    const self = this
    const q = new URLSearchParams()
    if (collection) q.set('collection', collection)
    if (key) q.set('key', key)
    if (watch?.length) q.set('watch', watch.join(','))
    const qs = q.toString()
    const url = `${self.baseUrl}/realtime${qs ? '?' + qs : ''}`

    if (typeof EventSource !== 'undefined') {
      const es = new EventSource(url, { withCredentials: false })
      // EventSource cannot set headers; use the share-token query path.
      if (self.share) { es.close(); throw new Error('OnyxBase: use realtimeStream() for share tokens (EventSource cannot send headers)') }
      return es
    }
    // Node: manual SSE over fetch.
    return {
      async *events() {
        const headers = self.share ? { 'X-Share-Token': self.credential } : { Authorization: `Bearer ${self.credential}` }
        const res = await fetch(url, { headers })
        const reader = res.body.getReader()
        const dec = new TextDecoder()
        let buf = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          let i
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, i); buf = buf.slice(i + 2)
            let event = 'message', data = ''
            for (const line of frame.split('\n')) {
              if (line.startsWith('event: ')) event = line.slice(7)
              if (line.startsWith('data: ')) data = line.slice(6)
            }
            if (data) { try { data = JSON.parse(data) } catch { /* raw */ } }
            yield { event, data }
          }
        }
      },
      close() {},
    }
  }

  // ── CDN (file delivery layer, PRD §2) ───────────────────────────────────
  get cdn() {
    const self = this
    return {
      /** List deliverable files + URLs. */
      async list() { return self._req('GET', '/cdn') },
      /** Delivery info for one file (URLs, contentType, cache headers). */
      async get(fileId) { return self._req('GET', `/cdn/${encodeURIComponent(fileId)}`) },
      /** Mint a signed time-limited download URL (?ttlMinutes). */
      async signedUrl(fileId, ttlMinutes) { return self._req('GET', `/cdn/${encodeURIComponent(fileId)}/signed${ttlMinutes ? '?ttlMinutes=' + ttlMinutes : ''}`) },
      /** Download counts + delivery metadata. */
      async stats(fileId) { return self._req('GET', `/cdn/${encodeURIComponent(fileId)}/stats`) },
    }
  }

  // ── Chronicle (activity history, PRD §2) ─────────────────────────────────
  get chronicle() {
    const self = this
    return {
      /** Activity history (?limit, offset, action, since). */
      async list({ limit, offset, action, since } = {}) {
        const q = new URLSearchParams()
        if (limit) q.set('limit', limit)
        if (offset) q.set('offset', offset)
        if (action) q.set('action', action)
        if (since) q.set('since', since)
        const qs = q.toString()
        return self._req('GET', `/chronicle${qs ? '?' + qs : ''}`)
      },
      /** Per-action counts. */
      async stats() { return self._req('GET', '/chronicle?stats=1') },
      /** Full trail for one key. */
      async keyTrail(key) { return self._req('GET', `/chronicle/keys/${encodeURIComponent(key)}`) },
    }
  }

  // ── Relations (document links, PRD §4) ───────────────────────────────────
  get relations() {
    const self = this
    return {
      /** List every recorded relation. */
      async list() { return self._req('GET', '/relations') },
      /** Set a document's reference list { targets: [{collection, id}] }. */
      async set(collection, docId, targets) { return self._req('PUT', `/relations/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`, { targets }) },
      /** Append one reference. */
      async link(collection, docId, target) { return self._req('POST', `/relations/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`, { target }) },
      /** Read a document's references. */
      async get(collection, docId) { return self._req('GET', `/relations/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`) },
      /** Hydrate referenced documents (join). */
      async resolve(collection, docId) { return self._req('GET', `/relations/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}/resolve`) },
      /** Remove one target (or the whole link). */
      async unlink(collection, docId, target) {
        const t = target ? `?target=${encodeURIComponent(target.collection + '/' + target.id)}` : ''
        return self._req('DELETE', `/relations/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}${t}`)
      },
      /** Reverse lookup: who references { collection, id }? */
      async referencedBy({ collection, id }) { return self._req('POST', '/relations/query', { collection, id }) },
    }
  }

  // ── Indexes (field indexes, PRD §4) ──────────────────────────────────────
  get indexes() {
    const self = this
    return {
      async list() { return self._req('GET', '/indexes') },
      async create({ collection, field, unique }) { return self._req('POST', '/indexes', { collection, field, unique }) },
      async remove(collection, field) { return self._req('DELETE', `/indexes?collection=${encodeURIComponent(collection)}&field=${encodeURIComponent(field)}`) },
      async lookup(collection, field, value) { return self._req('GET', `/indexes/${encodeURIComponent(collection)}/${encodeURIComponent(field)}/lookup?value=${encodeURIComponent(value)}`) },
    }
  }

  // ── Snapshots & backup (PRD §1 + §2) ────────────────────────────────────
  get snapshots() {
    const self = this
    return {
      async list() { return self._req('GET', '/snapshots') },
      async create({ label, collections } = {}) { return self._req('POST', '/snapshots', { label, collections }) },
      async get(id) { return self._req('GET', `/snapshots/${encodeURIComponent(id)}`) },
      async download(id) { return self._req('GET', `/snapshots/${encodeURIComponent(id)}/download`) },
      async restore(id) { return self._req('POST', `/snapshots/${encodeURIComponent(id)}/restore`, {}) },
      async remove(id) { return self._req('DELETE', `/snapshots/${encodeURIComponent(id)}`) },
    }
  }
  get backup() {
    const self = this
    return {
      async export(collection) { return self._req('GET', `/backup/export${collection ? '?collection=' + encodeURIComponent(collection) : ''}`) },
      async import(data) { return self._req('POST', '/backup/import', { data }) },
    }
  }

  // ── Namespaces (app isolation, PRD §1) ──────────────────────────────────
  get namespaces() {
    const self = this
    return {
      async list() { return self._req('GET', '/namespaces') },
      async create({ name, description }) { return self._req('POST', '/namespaces', { name, description }) },
      async get(name) { return self._req('GET', `/namespaces/${encodeURIComponent(name)}`) },
      async transfer(name, collection) { return self._req('POST', `/namespaces/${encodeURIComponent(name)}/transfer`, { collection }) },
      async remove(name, { purge } = {}) { return self._req('DELETE', `/namespaces/${encodeURIComponent(name)}${purge ? '?purge=1' : ''}`) },
    }
  }

  // ── Transactions (PRD §1) ────────────────────────────────────────────────
  get transactions() {
    const self = this
    return {
      async capability() { return self._req('GET', '/transactions') },
      /** { operations: [{type: set|del, key, value?, collection?}], mode? } */
      async run(operations, { mode } = {}) { return self._req('POST', '/transactions', { operations, mode }) },
    }
  }

  // ── CORS manager (PRD §3) ────────────────────────────────────────────────
  get cors() {
    const self = this
    return {
      async list() { return self._req('GET', '/cors') },
      async set(origins) { return self._req('PUT', '/cors', { origins }) },
      async allow(origin) { return self._req('POST', '/cors', { origin }) },
      async disallow(origin) { return self._req('DELETE', `/cors?origin=${encodeURIComponent(origin)}`) },
    }
  }
}

export default OnyxBase
