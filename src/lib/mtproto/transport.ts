/** Minimal Saved Messages surface the KV engine and file service depend on. */
export interface SavedMsg {
  id: number
  text: string
  hasDoc: boolean
  /** document size in bytes */
  size?: number
}

export interface Transport {
  send(text: string): Promise<SavedMsg>
  sendDoc(data: Buffer, name: string, caption: string): Promise<SavedMsg>
  /** false when the message no longer exists / cannot be edited */
  edit(id: number, text: string): Promise<boolean>
  editDoc(id: number, data: Buffer, name: string, caption: string): Promise<boolean>
  get(ids: number[]): Promise<(SavedMsg | null)[]>
  pinned(): Promise<SavedMsg[]>
  search(query: string, offsetId: number, limit: number): Promise<SavedMsg[]>
  /** messages newer than minId, oldest first */
  after(minId: number, limit: number): Promise<SavedMsg[]>
  pin(id: number): Promise<void>
  del(ids: number[]): Promise<void>
  download(id: number): Promise<Buffer | null>
  /** bytes [start, end] inclusive */
  stream(id: number, start: number, end: number): AsyncIterable<Buffer>
}
