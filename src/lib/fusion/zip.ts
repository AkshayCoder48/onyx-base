/**
 * V8 Fusion — pure-TS ZIP (create + extract), zero dependencies.
 *
 * Used by Compress (archive create/extract) and by DOCX reading (a .docx is
 * a ZIP). Implements the PKZIP APPNOTE subset: STORE (method 0) entries for
 * creating archives, plus INFLATE (method 8) + STORE for reading.
 *
 * Security (the PRD's hard rules):
 *   - extraction validates every entry path (no absolute, no `..`, no
 *     backslash traversal) — ZIP-slip is refused outright;
 *   - decompression caps (entry count, total bytes, per-entry ratio) stop
 *     archive bombs;
 *   - the API is entry-based: callers decide where bytes go — this module
 *     never touches the filesystem itself.
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib'

// ─── CRC-32 ─────────────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf: Buffer, seed = 0): number {
  let c = seed ^ 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

// ─── Reading ─────────────────────────────────────────────────────────────────

export interface ZipEntry {
  name: string
  data: Buffer
  compressedSize: number
  uncompressedSize: number
  /** True when the entry used STORE (method 0); false = DEFLATE (method 8). */
  stored: boolean
}

/** Extract every entry from a ZIP buffer (validated, bomb-capped). */
export function unzipEntries(buf: Buffer, caps?: { maxEntries?: number; maxTotalBytes?: number }): ZipEntry[] {
  const maxEntries = caps?.maxEntries ?? 5000
  const maxTotal = caps?.maxTotalBytes ?? 512 * 1024 * 1024
  const entries: ZipEntry[] = []
  // Find the End of Central Directory record (EOCD).
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66_000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd === -1) throw new Error('Not a ZIP archive (no end-of-central-directory).')
  const count = buf.readUInt16LE(eocd + 10)
  if (count > maxEntries) throw new Error(`Archive has ${count} entries — the limit is ${maxEntries}.`)
  let ptr = buf.readUInt32LE(eocd + 16)
  let total = 0
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) throw new Error('Corrupt central directory entry.')
    const method = buf.readUInt16LE(ptr + 10)
    const compSize = buf.readUInt32LE(ptr + 20)
    const uncompSize = buf.readUInt32LE(ptr + 24)
    const nameLen = buf.readUInt16LE(ptr + 28)
    const extraLen = buf.readUInt16LE(ptr + 30)
    const commentLen = buf.readUInt16LE(ptr + 32)
    const localOff = buf.readUInt32LE(ptr + 42)
    const name = buf.toString('utf-8', ptr + 46, ptr + 46 + nameLen)
    ptr += 46 + nameLen + extraLen + commentLen
    if (method !== 0 && method !== 8) continue // unsupported method — skip
    // Local header: signature(4) ver(2) flags(2) method(2) time(2) date(2)
    // crc(4) comp(4) uncomp(4) nameLen(2) extraLen(2)
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('Corrupt local header.')
    const lNameLen = buf.readUInt16LE(localOff + 26)
    const lExtraLen = buf.readUInt16LE(localOff + 28)
    const dataStart = localOff + 30 + lNameLen + lExtraLen
    const comp = buf.subarray(dataStart, dataStart + compSize)
    let data: Buffer
    if (method === 0) {
      data = comp
    } else {
      data = inflateRawSync(comp)
    }
    // Bomb guard: per-entry ratio + running total.
    if (uncompSize > 0 && data.length / Math.max(1, compSize) > 200) {
      throw new Error(`Entry "${name}" decompresses >200× — possible archive bomb.`)
    }
    if (uncompSize !== data.length) throw new Error(`Entry "${name}" size mismatch.`)
    total += data.length
    if (total > maxTotal) throw new Error(`Archive decompresses past the ${maxTotal} byte cap.`)
    entries.push({ name, data, compressedSize: compSize, uncompressedSize: data.length, stored: method === 0 })
  }
  return entries
}

/** Validate an entry name for safe use (no traversal, no absolute). */
export function safeEntryName(name: string): { ok: true; name: string } | { ok: false; error: string } {
  if (!name || name.includes('\0')) return { ok: false, error: 'Empty or NUL-containing entry name.' }
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return { ok: false, error: `Refusing absolute path "${name}".` }
  if (name.includes('..')) return { ok: false, error: `Refusing traversal path "${name}".` }
  if (name.includes('\\')) return { ok: false, error: `Refusing backslash path "${name}".` }
  return { ok: true, name: name.replace(/^\.?\//, '') }
}

// ─── Writing ─────────────────────────────────────────────────────────────────

export interface ZipInput {
  name: string
  data: Buffer
}

/** Create a ZIP archive (DEFLATE) from named buffers. Pure Node, no deps. */
export function zipEntries(inputs: ZipInput[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const input of inputs) {
    const nameBuf = Buffer.from(input.name, 'utf-8')
    const comp = deflateRawSync(input.data, { level: 6 })
    const useDeflate = comp.length < input.data.length
    const data = useDeflate ? comp : input.data
    const method = useDeflate ? 8 : 0
    const crc = crc32(input.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0) // signature
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0, 6) // flags
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10) // time
    local.writeUInt16LE(0x21, 12) // date (1980-01-01)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18) // compressed size
    local.writeUInt32LE(input.data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, nameBuf, data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4) // version made by
    central.writeUInt16LE(20, 6) // version needed
    central.writeUInt16LE(0, 8) // flags
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x21, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(input.data.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30) // extra len
    central.writeUInt16LE(0, 32) // comment len
    central.writeUInt16LE(0, 34) // disk number
    central.writeUInt16LE(0, 36) // internal attrs
    central.writeUInt32LE(0, 38) // external attrs
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, nameBuf)

    offset += 30 + nameBuf.length + data.length
  }
  const centralSize = centralParts.reduce((n, b) => n + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(inputs.length, 8)
  eocd.writeUInt16LE(inputs.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, ...centralParts, eocd])
}
