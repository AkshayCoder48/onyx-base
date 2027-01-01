/**
 * OnyxBase KV engine over Telegram Saved Messages.
 *
 * Layout
 *   #onyxkv\n{json}           one record (text message, edited in place)
 *   document, caption #onyxkv gzip pack (batch writes / large values)
 *   document, caption "#onyxidx rev=N"  pinned index: key -> [msgId, version]
 *
 * Semantics: a write resolves only after Telegram confirmed both the records
 * and the index. Multi-message writes are NOT atomic; ordering is
 * records -> index -> garbage deletion, so interruption never loses the old
 * value, and orphaned newer records are recovered on the next load.
 * Concurrent writers in different processes are last-write-wins.
 */
import { gzipSync, gunzipSync } from 'node:zlib'
import type { SavedMsg, Transport } from '@/lib/mtproto/transport'

export interface Entry {
  key: string
  value: unknown
  /** canonical JSON of value, used for change detection */
  json: string
  version: number
  createdAt: number
  updatedAt: number
  /** ms epoch, 0 = no expiry */
  expiresAt: number
  msgId: number
}

interface WireRecord {
  k: string
  val: unknown
  ver: number
  c: number
  u: number
  x?: number
}

export interface Change {
  key: string
  /** undefined = delete */
  value?: unknown
  expiresAt?: number
}

const REC_TAG = '#onyxkv'
const IDX_TAG = '#onyxidx'
const TEXT_LIMIT = 4000
const PACK_THRESHOLD = 8
const PACK_MAX_RECORDS = 500
const PACK_MAX_BYTES = 4 * 1024 * 1024

export const engineStats = { hits: 0, refreshes: 0, loads: 0, commits: 0, records: 0, rebuilds: 0, corrupted: 0, duplicates: 0, lastLoadMs: 0, lastCommitMs: 0 }

const envelope = (r: WireRecord[]) => JSON.stringify({ database: 'onyxbase', version: 10, type: 'kv_record', schema_version: 1, r })

export class KVStore {
  private entries = new Map<string, Entry>()
  private index = { msgId: 0, rev: 0, highWater: 0 }
  private checkedAt = 0
  private loaded = false
  private chain: Promise<unknown> = Promise.resolve()
  /** bumps every time the in-memory view is replaced from Telegram */
  generation = 0

  constructor(
    private readonly tg: Transport,
    private readonly ttlMs = Number(process.env.ONYXBASE_CACHE_TTL_MS || 5000),
  ) {}

  /** serialize load/refresh/commit per store */
  private lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => {})
    return run
  }

  get revision() {
    return this.index.rev
  }

  invalidate() {
    this.loaded = false
  }

  /** Make the cache usable. `strict` revalidates against Telegram even if fresh. */
  ensure(strict = false): Promise<void> {
    if (this.loaded && !strict && Date.now() - this.checkedAt < this.ttlMs) {
      engineStats.hits++
      return Promise.resolve()
    }
    return this.lock(() => this.sync())
  }

  private async sync() {
    if (!this.loaded) return this.load()
    engineStats.refreshes++
    if (this.index.msgId) {
      const [m] = await this.tg.get([this.index.msgId])
      if (!m || this.parseRev(m.text) !== this.index.rev) return this.load()
    } else {
      // nothing written yet by us — another instance may have created the DB
      return this.load()
    }
    this.checkedAt = Date.now()
  }

  private parseRev(caption: string) {
    return Number(/rev=(\d+)/.exec(caption)?.[1] ?? 0)
  }

  private async parseRecords(m: SavedMsg): Promise<WireRecord[]> {
    if (!m.text.startsWith(REC_TAG)) return []
    try {
      let body: string
      if (m.hasDoc) {
        const buf = await this.tg.download(m.id)
        if (!buf) return []
        body = gunzipSync(buf).toString('utf8')
      } else {
        body = m.text.slice(m.text.indexOf('\n') + 1)
      }
      const doc = JSON.parse(body)
      return Array.isArray(doc.r) ? doc.r : []
    } catch {
      engineStats.corrupted++
      return []
    }
  }

  private put(r: WireRecord, msgId: number) {
    this.entries.set(r.k, { key: r.k, value: r.val, json: JSON.stringify(r.val), version: r.ver, createdAt: r.c, updatedAt: r.u, expiresAt: r.x ?? 0, msgId })
  }

  private async findIndex(): Promise<SavedMsg | null> {
    let found = (await this.tg.pinned()).filter((m) => m.hasDoc && m.text.startsWith(IDX_TAG))
    if (!found.length) found = (await this.tg.search(IDX_TAG, 0, 10)).filter((m) => m.hasDoc && m.text.startsWith(IDX_TAG))
    return found.sort((a, b) => this.parseRev(b.text) - this.parseRev(a.text))[0] ?? null
  }

  private async load() {
    const started = Date.now()
    engineStats.loads++
    const idxMsg = await this.findIndex()
    let keys: Record<string, [number, number]> | null = null
    let highWater = 0
    if (idxMsg) {
      try {
        const doc = JSON.parse(gunzipSync((await this.tg.download(idxMsg.id))!).toString('utf8'))
        keys = doc.k
        highWater = doc.hw
      } catch {
        engineStats.corrupted++
      }
    }
    this.entries.clear()
    this.index = { msgId: idxMsg?.id ?? 0, rev: idxMsg ? this.parseRev(idxMsg.text) : 0, highWater }

    if (!keys) {
      await this.rebuild()
    } else {
      const ids = [...new Set(Object.values(keys).map((v) => v[0]))]
      for (let i = 0; i < ids.length; i += 100) {
        const msgs = await this.tg.get(ids.slice(i, i + 100))
        for (const m of msgs) {
          if (!m) continue // stale index entry: message deleted by the user
          for (const r of await this.parseRecords(m)) {
            if (keys[r.k]?.[0] === m.id) this.put(r, m.id)
          }
        }
      }
      // recover writes that reached Telegram but not the index
      let cursor = highWater
      for (let page = 0; page < 10; page++) {
        const msgs = await this.tg.after(cursor, 100)
        for (const m of msgs) {
          for (const r of await this.parseRecords(m)) {
            if (r.ver > (this.entries.get(r.k)?.version ?? 0)) this.put(r, m.id)
          }
        }
        if (msgs.length < 100) break
        cursor = msgs[msgs.length - 1].id
      }
    }
    this.loaded = true
    this.generation++
    this.checkedAt = Date.now()
    engineStats.records = this.entries.size
    engineStats.lastLoadMs = Date.now() - started
  }

  /** Index missing or corrupt: paginate only OnyxBase records. */
  private async rebuild() {
    let offset = 0
    const duplicates: number[] = []
    for (;;) {
      const msgs = await this.tg.search(REC_TAG, offset, 100)
      if (!msgs.length) break
      for (const m of msgs) {
        const records = await this.parseRecords(m)
        let used = false
        for (const r of records) {
          this.index.highWater = Math.max(this.index.highWater, m.id)
          const cur = this.entries.get(r.k)
          if (!cur || r.ver > cur.version) {
            this.put(r, m.id)
            used = true
          }
        }
        if (!used && records.length === 1) duplicates.push(m.id)
      }
      offset = msgs[msgs.length - 1].id
      if (msgs.length < 100) break
    }
    if (this.entries.size) engineStats.rebuilds++
    if (duplicates.length) {
      engineStats.duplicates += duplicates.length
      await this.tg.del(duplicates)
    }
  }

  /** Maintenance: discard the index and rebuild it from the record messages. */
  rebuildIndex(): Promise<void> {
    return this.lock(async () => {
      await this.load()
      this.entries.clear()
      this.index.highWater = 0
      await this.rebuild()
      await this.writeIndex(this.entries)
      this.generation++
    })
  }

  // ── reads (cache only; call ensure() first) ────────────────────────────
  private live(e: Entry | undefined): Entry | undefined {
    return e && (!e.expiresAt || e.expiresAt > Date.now()) ? e : undefined
  }
  peek(key: string): Entry | undefined {
    return this.live(this.entries.get(key))
  }
  all(): Entry[] {
    return [...this.entries.values()].filter((e) => this.live(e))
  }
  /** including expired, for garbage collection */
  raw(): Map<string, Entry> {
    return this.entries
  }

  // ── writes ─────────────────────────────────────────────────────────────
  commit(changes: Change[]): Promise<void> {
    if (!changes.length) return Promise.resolve()
    return this.lock(async () => {
      const started = Date.now()
      await this.sync()
      try {
        await this.write(changes)
      } catch (e) {
        this.loaded = false // never serve unconfirmed state
        throw e
      }
      engineStats.commits++
      engineStats.records = this.entries.size
      engineStats.lastCommitMs = Date.now() - started
    })
  }

  private async write(changes: Change[]) {
    const now = Date.now()
    const next = new Map(this.entries)
    const writes = new Map<string, WireRecord>()
    const touched = new Set<number>() // old message ids losing a member

    for (const ch of changes) {
      const old = next.get(ch.key)
      if (ch.value === undefined) {
        if (!old) continue
        touched.add(old.msgId)
        next.delete(ch.key)
        writes.delete(ch.key)
      } else {
        writes.set(ch.key, { k: ch.key, val: ch.value, ver: (old?.version ?? 0) + 1, c: old?.createdAt ?? now, u: now, x: ch.expiresAt || undefined })
        if (old) touched.add(old.msgId)
      }
    }
    if (!writes.size && !touched.size) return

    // compact packs that lose members so no stale copy survives
    const members = new Map<number, Entry[]>()
    for (const e of next.values()) if (touched.has(e.msgId)) (members.get(e.msgId) ?? members.set(e.msgId, []).get(e.msgId)!).push(e)
    for (const group of members.values()) {
      for (const e of group) {
        if (!writes.has(e.key)) writes.set(e.key, { k: e.key, val: e.value, ver: e.version + 1, c: e.createdAt, u: e.updatedAt, x: e.expiresAt || undefined })
      }
    }
    const shared = new Map<number, number>()
    for (const e of this.entries.values()) shared.set(e.msgId, (shared.get(e.msgId) ?? 0) + 1)

    const reused = new Set<number>()
    const commitRecord = (r: WireRecord, msgId: number) => {
      next.set(r.k, { key: r.k, value: r.val, json: JSON.stringify(r.val), version: r.ver, createdAt: r.c, updatedAt: r.u, expiresAt: r.x ?? 0, msgId })
      this.index.highWater = Math.max(this.index.highWater, msgId)
    }
    const sendPack = async (records: WireRecord[]) => {
      const m = await this.tg.sendDoc(gzipSync(envelope(records)), 'onyxkv.json.gz', REC_TAG)
      for (const r of records) commitRecord(r, m.id)
    }
    const writeOne = async (r: WireRecord) => {
      const text = `${REC_TAG}\n${envelope([r])}`
      if (text.length > TEXT_LIMIT) return sendPack([r])
      const old = this.entries.get(r.k)
      if (old && shared.get(old.msgId) === 1 && (await this.tg.edit(old.msgId, text))) {
        reused.add(old.msgId)
        return commitRecord(r, old.msgId)
      }
      const m = await this.tg.send(text)
      commitRecord(r, m.id)
    }

    const records = [...writes.values()]
    if (records.length <= PACK_THRESHOLD) {
      await Promise.all(records.map(writeOne))
    } else {
      let pack: WireRecord[] = []
      let size = 0
      for (const r of records) {
        const n = Buffer.byteLength(JSON.stringify(r))
        if (pack.length && (pack.length >= PACK_MAX_RECORDS || size + n > PACK_MAX_BYTES)) {
          await sendPack(pack)
          pack = []
          size = 0
        }
        pack.push(r)
        size += n
      }
      if (pack.length) await sendPack(pack)
    }

    await this.writeIndex(next)
    this.entries = next

    const garbage = [...touched].filter((id) => !reused.has(id))
    if (garbage.length) await this.tg.del(garbage).catch(() => {}) // index already excludes them
  }

  private async writeIndex(entries: Map<string, Entry>) {
    const rev = this.index.rev + 1
    const k: Record<string, [number, number]> = {}
    for (const e of entries.values()) k[e.key] = [e.msgId, e.version]
    const data = gzipSync(JSON.stringify({ rev, hw: this.index.highWater, k }))
    const caption = `${IDX_TAG} rev=${rev}`
    if (!this.index.msgId || !(await this.tg.editDoc(this.index.msgId, data, 'onyxidx.json.gz', caption))) {
      const m = await this.tg.sendDoc(data, 'onyxidx.json.gz', caption)
      this.index.msgId = m.id
      await this.tg.pin(m.id).catch(() => {}) // search fallback finds it anyway
    }
    this.index.rev = rev
    this.checkedAt = Date.now()
  }
}
