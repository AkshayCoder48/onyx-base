/**
 * IgnisDB LSM-Tree architecture port (github.com/buraksocial/IgnisDB) — SSTable.
 * Telegram-backed variant for OnyxBase V7 'Ignis'.
 *
 * Port of IgnisDB v2 (github.com/buraksocial/IgnisDB) sstable.py — the
 * immutable sorted string table. The byte layout is preserved exactly; where
 * Python mmapped a file, this port operates on an in-memory Buffer (the
 * Telegram tier fetches those bytes). Bloom filter and sparse index parse
 * lazily, on first use, instead of eagerly in open().
 *
 * Layout:
 * [Header: 16 bytes]  MAGIC(4) | version UInt16LE(2) | entry_count UInt32LE(4) | reserved(6)
 * [Data block]        per entry: key_len UInt32LE | key | value_len UInt32LE | value
 * [Index block]       sparse: [key_len][key][offset UInt64LE] — first key of each
 *                     ~BLOCK_SIZE-byte window (and always entry 0)
 * [Bloom block]       BloomFilter.serialize()
 * [Footer: 16 bytes]  index_offset UInt64LE | bloom_offset UInt64LE
 *
 * Tombstone convention: a zero-length value means DELETED (exactly IgnisDB).
 * buildSSTable requires entries already sorted ascending by Buffer.compare.
 */

import { BloomFilter } from './bloom';

/** File/format marker. */
export const MAGIC: Buffer = Buffer.from('IGDB', 'ascii');
/** On-disk format version. */
export const VERSION = 1;
/** Sparse index granularity in bytes. */
export const BLOCK_SIZE = 4096;

/** A single sorted key/value record. */
export interface SsEntry {
  key: Buffer;
  value: Buffer;
}

/** One sparse index entry: first key of a block + its byte offset. */
interface SparseIndexEntry {
  key: Buffer;
  offset: bigint;
}

/**
 * Build an SSTable Buffer from entries. Entries MUST already be sorted
 * ascending by Buffer.compare (the caller's contract — only emptiness is
 * checked, exactly like Python).
 */
export function buildSSTable(entries: SsEntry[]): Buffer {
  if (entries.length === 0) {
    throw new Error('Cannot build SSTable from empty entry list');
  }

  // === Data block ===
  const dataChunks: Buffer[] = [];
  const indexEntries: Array<{ key: Buffer; offset: number }> = [];
  let bytesSinceLastIndex = 0;
  let offset = 16; // header size

  for (let i = 0; i < entries.length; i++) {
    const { key, value } = entries[i];
    // Record a sparse index entry at block boundaries (and for entry 0).
    if (bytesSinceLastIndex >= BLOCK_SIZE || i === 0) {
      indexEntries.push({ key, offset });
      bytesSinceLastIndex = 0;
    }
    const record = Buffer.alloc(8 + key.length + value.length);
    record.writeUInt32LE(key.length, 0);
    key.copy(record, 4);
    record.writeUInt32LE(value.length, 4 + key.length);
    value.copy(record, 8 + key.length);
    dataChunks.push(record);
    offset += record.length;
    bytesSinceLastIndex += record.length;
  }

  // === Index block ===
  const indexOffset = offset;
  const indexChunks: Buffer[] = [];
  for (const indexEntry of indexEntries) {
    const record = Buffer.alloc(4 + indexEntry.key.length + 8);
    record.writeUInt32LE(indexEntry.key.length, 0);
    indexEntry.key.copy(record, 4);
    record.writeBigUInt64LE(BigInt(indexEntry.offset), 4 + indexEntry.key.length);
    indexChunks.push(record);
  }
  const bloomOffset =
    indexOffset + indexChunks.reduce((sum, chunk) => sum + chunk.length, 0);

  // === Bloom block ===
  const bloom = BloomFilter.fromKeys(entries.map((entry) => entry.key));
  const bloomData = bloom.serialize();

  // === Header (16 bytes) ===
  const header = Buffer.alloc(16);
  MAGIC.copy(header, 0);
  header.writeUInt16LE(VERSION, 4);
  header.writeUInt32LE(entries.length, 6);
  // bytes 10..15 reserved (already zero)

  // === Footer (16 bytes) ===
  const footer = Buffer.alloc(16);
  footer.writeBigUInt64LE(BigInt(indexOffset), 0);
  footer.writeBigUInt64LE(BigInt(bloomOffset), 8);

  return Buffer.concat([header, ...dataChunks, ...indexChunks, bloomData, footer]);
}

/** Immutable sorted string table over an in-memory Buffer. */
export class SSTable {
  private readonly buf: Buffer;
  private readonly version: number;
  private readonly _entryCount: number;
  private readonly indexOffset: number;
  private readonly bloomOffset: number;

  /** undefined = not yet parsed (lazy); null = parsed but absent/corrupt. */
  private bloomCache: BloomFilter | null | undefined;
  private indexCache: SparseIndexEntry[] | undefined;
  private firstKeyCache: Buffer | null | undefined;
  private lastKeyCache: Buffer | null | undefined;

  private constructor(buf: Buffer) {
    if (buf.length < 4 || !buf.subarray(0, 4).equals(MAGIC)) {
      throw new Error('Invalid SSTable magic');
    }
    if (buf.length < 32) {
      throw new Error('Invalid SSTable: truncated (missing footer)');
    }
    this.buf = buf;
    this.version = buf.readUInt16LE(4);
    if (this.version !== VERSION) {
      throw new Error(`Unsupported SSTable version: ${this.version}`);
    }
    this._entryCount = buf.readUInt32LE(6);
    // Footer (last 16 bytes): [index_offset: UInt64LE][bloom_offset: UInt64LE].
    this.indexOffset = Number(buf.readBigUInt64LE(buf.length - 16));
    this.bloomOffset = Number(buf.readBigUInt64LE(buf.length - 8));
    // Bloom filter and sparse index parse lazily, on first use.
  }

  /** Parse a serialized SSTable (header + footer now, index/bloom lazily). */
  static from(buf: Buffer): SSTable {
    return new SSTable(buf);
  }

  /** Bloom check; no bloom filter present means "must scan" (true). */
  mightContain(key: Buffer): boolean {
    const bloom = this.bloom();
    if (bloom === null) {
      return true;
    }
    return bloom.mightContain(key);
  }

  /**
   * Look up a key: bloom filter → sparse-index binary search for the starting
   * block offset (largest index key <= target, default 16 = after the
   * header) → sequential scan within the data block while sorted order
   * allows an early exit.
   */
  get(key: Buffer): Buffer | null {
    // Bloom filter check first.
    if (!this.mightContain(key)) {
      return null;
    }

    // Find the starting offset for the block that might contain the key.
    const index = this.sparseIndex();
    let startOffset = 16; // default: start of data (after header)
    if (index.length > 0) {
      let lo = 0;
      let hi = index.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (Buffer.compare(index[mid].key, key) <= 0) {
          startOffset = Number(index[mid].offset);
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
    }

    // Sequential scan with a local cursor (Buffer has no seek()).
    let pos = startOffset;
    while (pos < this.indexOffset) {
      if (pos + 4 > this.buf.length) break;
      const keyLen = this.buf.readUInt32LE(pos);
      if (keyLen === 0 || keyLen > 10 * 1024 * 1024) break;

      if (pos + 8 + keyLen > this.buf.length) break;
      const currentKey = this.buf.subarray(pos + 4, pos + 4 + keyLen);
      const valueLen = this.buf.readUInt32LE(pos + 4 + keyLen);

      const cmp = Buffer.compare(currentKey, key);
      if (cmp === 0) {
        const valueStart = pos + 8 + keyLen;
        if (valueStart + valueLen > this.buf.length) return null;
        return Buffer.from(this.buf.subarray(valueStart, valueStart + valueLen));
      }
      if (cmp > 0) {
        break; // past our key — data is sorted, so it cannot appear later
      }
      // Skip this entry's value bytes.
      pos += 8 + keyLen + valueLen;
    }
    return null;
  }

  /** Iterate over all key-value pairs in sorted order. */
  *iterAll(): IterableIterator<SsEntry> {
    let pos = 16; // just past the header
    for (let i = 0; i < this._entryCount; i++) {
      if (pos + 4 > this.buf.length) break;
      const keyLen = this.buf.readUInt32LE(pos);
      if (pos + 8 + keyLen > this.buf.length) break;
      const key = Buffer.from(this.buf.subarray(pos + 4, pos + 4 + keyLen));
      const valueLen = this.buf.readUInt32LE(pos + 4 + keyLen);
      const valueStart = pos + 8 + keyLen;
      if (valueStart + valueLen > this.buf.length) break;
      const value = Buffer.from(this.buf.subarray(valueStart, valueStart + valueLen));
      pos = valueStart + valueLen;
      yield { key, value };
    }
  }

  /** Number of entries recorded in the header. */
  get entryCount(): number {
    return this._entryCount;
  }

  /** Serialized size in bytes. */
  get sizeBytes(): number {
    return this.buf.length;
  }

  /** First entry's key (parsed lazily), or null when absent. */
  get firstKey(): Buffer | null {
    if (this.firstKeyCache !== undefined) {
      return this.firstKeyCache;
    }
    let firstKey: Buffer | null = null;
    if (this._entryCount > 0 && this.buf.length >= 20) {
      const keyLen = this.buf.readUInt32LE(16);
      if (keyLen > 0 && 20 + keyLen <= this.buf.length) {
        firstKey = Buffer.from(this.buf.subarray(20, 20 + keyLen));
      }
    }
    this.firstKeyCache = firstKey;
    return firstKey;
  }

  /** Last entry's key (parsed lazily), or null when absent. */
  get lastKey(): Buffer | null {
    if (this.lastKeyCache !== undefined) {
      return this.lastKeyCache;
    }
    let lastKey: Buffer | null = null;
    let pos = 16;
    for (let i = 0; i < this._entryCount; i++) {
      if (pos + 4 > this.buf.length) break;
      const keyLen = this.buf.readUInt32LE(pos);
      if (pos + 8 + keyLen > this.buf.length) break;
      const valueLen = this.buf.readUInt32LE(pos + 4 + keyLen);
      lastKey = Buffer.from(this.buf.subarray(pos + 4, pos + 4 + keyLen));
      pos += 8 + keyLen + valueLen;
    }
    this.lastKeyCache = lastKey;
    return lastKey;
  }

  /** Parse the sparse index block once and cache it. */
  private sparseIndex(): SparseIndexEntry[] {
    if (this.indexCache !== undefined) {
      return this.indexCache;
    }
    const index: SparseIndexEntry[] = [];
    if (this.indexOffset > 0 && this.indexOffset < this.bloomOffset) {
      let pos = this.indexOffset;
      const end = this.bloomOffset;
      while (pos < end) {
        if (pos + 4 > end) break;
        const keyLen = this.buf.readUInt32LE(pos);
        pos += 4;
        if (pos + keyLen + 8 > end) break;
        const key = Buffer.from(this.buf.subarray(pos, pos + keyLen));
        pos += keyLen;
        const offset = this.buf.readBigUInt64LE(pos);
        pos += 8;
        index.push({ key, offset });
      }
    }
    this.indexCache = index;
    return index;
  }

  /** Parse the bloom block once and cache it; null when absent/corrupt. */
  private bloom(): BloomFilter | null {
    if (this.bloomCache !== undefined) {
      return this.bloomCache;
    }
    let bloom: BloomFilter | null = null;
    if (this.bloomOffset > 0 && this.bloomOffset < this.buf.length) {
      // Bloom sits between the index block and the footer.
      const bloomSize =
        this.indexOffset > this.bloomOffset
          ? this.indexOffset - this.bloomOffset
          : this.buf.length - 16 - this.bloomOffset;
      if (bloomSize > 0) {
        try {
          bloom = BloomFilter.deserialize(
            Buffer.from(
              this.buf.subarray(this.bloomOffset, this.bloomOffset + bloomSize),
            ),
          );
        } catch {
          bloom = null; // mirrors Python's permissive bloom load failure
        }
      }
    }
    this.bloomCache = bloom;
    return bloom;
  }
}
