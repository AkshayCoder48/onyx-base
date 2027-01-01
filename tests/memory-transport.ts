import type { SavedMsg, Transport } from '../src/lib/mtproto/transport'

/** In-memory stand-in for a Saved Messages chat. */
export class MemoryChat implements Transport {
  msgs = new Map<number, { text: string; data?: Buffer; pinned?: boolean }>()
  next = 1
  calls: Record<string, number> = {}
  failOn: string | null = null
  private hit(op: string) {
    this.calls[op] = (this.calls[op] ?? 0) + 1
    if (this.failOn === op) throw new Error(`injected failure: ${op}`)
  }
  private view(id: number): SavedMsg | null {
    const m = this.msgs.get(id)
    return m ? { id, text: m.text, hasDoc: !!m.data, size: m.data?.length } : null
  }
  private newest(filter: (id: number) => boolean) {
    return [...this.msgs.keys()].filter(filter).sort((a, b) => b - a).map((id) => this.view(id)!)
  }
  async send(text: string) { this.hit('send'); const id = this.next++; this.msgs.set(id, { text }); return this.view(id)! }
  async sendDoc(data: Buffer, _n: string, text: string) { this.hit('sendDoc'); const id = this.next++; this.msgs.set(id, { text, data }); return this.view(id)! }
  async edit(id: number, text: string) { this.hit('edit'); const m = this.msgs.get(id); if (!m) return false; m.text = text; return true }
  async editDoc(id: number, data: Buffer, _n: string, text: string) { this.hit('editDoc'); const m = this.msgs.get(id); if (!m) return false; m.text = text; m.data = data; return true }
  async get(ids: number[]) { this.hit('get'); return ids.map((i) => this.view(i)) }
  async pinned() { this.hit('pinned'); return this.newest((i) => !!this.msgs.get(i)!.pinned) }
  async search(q: string, offset: number, limit: number) { this.hit('search'); return this.newest((i) => this.msgs.get(i)!.text.startsWith(q) && (!offset || i < offset)).slice(0, limit) }
  async after(min: number, limit: number) { this.hit('after'); return this.newest((i) => i > min).reverse().slice(0, limit) }
  async pin(id: number) { this.msgs.get(id)!.pinned = true }
  async del(ids: number[]) { this.hit('del'); ids.forEach((i) => this.msgs.delete(i)) }
  async download(id: number) { this.hit('download'); return this.msgs.get(id)?.data ?? null }
  async *stream(id: number, start: number, end: number) { yield this.msgs.get(id)!.data!.subarray(start, end + 1) }
}
