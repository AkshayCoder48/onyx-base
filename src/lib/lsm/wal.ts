/**
 * IgnisDB LSM-Tree architecture port (github.com/buraksocial/IgnisDB) — write-ahead log.
 * Telegram-backed variant for OnyxBase V7 'Ignis'.
 *
 * Port of IgnisDB v2 (github.com/buraksocial/IgnisDB) wal.py — Write-Ahead Log,
 * the crash-recovery tier. Every mutation is appended here before it touches
 * the MemTable; after a crash the log replays to restore state. This module
 * owns the local-file tier — the remote (Telegram-backed) tier lives elsewhere.
 *
 * Entry format (little-endian):
 * [type: 1 byte][key_len: UInt32LE][key][value_len: UInt32LE][value][checksum: UInt32LE]
 *
 * The checksum is the plain byte sum of everything before the checksum field,
 * masked to 32 bits. (Python's docstring claimed CRC32, but its implementation
 * used a byte sum — we port the implementation, not the comment.) Empty values
 * are legal (value_len = 0); WAL_DELETE entries carry an empty value.
 *
 * replay()/decodeWalStream stop at the first corrupt or short entry, exactly
 * like Python's replay generator breaking on checksum mismatch.
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';

/** Entry type: normal put. */
export const WAL_PUT = 1;
/** Entry type: tombstone delete. */
export const WAL_DELETE = 2;
/** Magic marker reserved for stream/format validation. */
export const WAL_MAGIC: Buffer = Buffer.from('IGWL', 'ascii');

/** One decoded WAL record. */
export interface WalEntry {
  type: number;
  key: Buffer;
  value: Buffer;
}

/** Encode one entry: header + key + value + 32-bit byte-sum checksum. */
export function encodeWalEntry(type: number, key: Buffer, value: Buffer): Buffer {
  const entry = Buffer.alloc(1 + 4 + key.length + 4 + value.length);
  let pos = 0;
  entry.writeUInt8(type & 0xff, pos);
  pos += 1;
  entry.writeUInt32LE(key.length, pos);
  pos += 4;
  key.copy(entry, pos);
  pos += key.length;
  entry.writeUInt32LE(value.length, pos);
  pos += 4;
  value.copy(entry, pos);

  let checksum = 0;
  for (let i = 0; i < entry.length; i++) {
    checksum += entry[i];
  }
  const out = Buffer.alloc(entry.length + 4);
  entry.copy(out, 0);
  out.writeUInt32LE(checksum >>> 0, entry.length);
  return out;
}

/**
 * Decode every intact entry from a WAL byte stream. Iteration stops at the
 * first corrupt (checksum mismatch / impossible length) or truncated entry;
 * nothing is skipped or repaired.
 */
export function decodeWalStream(buf: Buffer): WalEntry[] {
  const entries: WalEntry[] = [];
  let pos = 0;

  while (pos < buf.length) {
    const entryStart = pos;

    // type: 1 byte
    if (pos + 1 > buf.length) break;
    const type = buf.readUInt8(pos);
    pos += 1;

    // key_len: UInt32LE
    if (pos + 4 > buf.length) break;
    const keyLen = buf.readUInt32LE(pos);
    pos += 4;
    if (keyLen > 10 * 1024 * 1024) break; // sanity bound, mirrors Python

    // key bytes
    if (pos + keyLen > buf.length) break;
    const key = Buffer.from(buf.subarray(pos, pos + keyLen));
    pos += keyLen;

    // value_len: UInt32LE
    if (pos + 4 > buf.length) break;
    const valueLen = buf.readUInt32LE(pos);
    pos += 4;

    // value bytes (may be empty)
    if (pos + valueLen > buf.length) break;
    const value = Buffer.from(buf.subarray(pos, pos + valueLen));
    pos += valueLen;

    // checksum: UInt32LE
    if (pos + 4 > buf.length) break;
    const stored = buf.readUInt32LE(pos);

    let checksum = 0;
    for (let i = entryStart; i < pos; i++) {
      checksum += buf[i];
    }
    if ((checksum >>> 0) !== stored) break;

    pos += 4;
    entries.push({ type, key, value });
  }

  return entries;
}

/** Local-file Write-Ahead Log over node:fs (synchronous, append-only). */
export class WalFile {
  private readonly walPath: string;
  private fd: number | null = null;
  private position = 0;

  constructor(walPath: string) {
    this.walPath = walPath;
  }

  /** Open (creating if missing) the log for appending and record its size. */
  open(): void {
    if (this.fd === null) {
      this.fd = openSync(this.walPath, 'a');
    }
    this.position = this.sizeBytes;
  }

  /** Append one encoded entry synchronously. Auto-opens if needed. */
  appendSync(type: number, key: Buffer, value: Buffer): void {
    if (this.fd === null) {
      this.open();
    }
    const entry = encodeWalEntry(type, key, value);
    appendFileSync(this.walPath, entry);
    this.position += entry.length;
  }

  /**
   * Read the whole log and decode it. decodeWalStream verifies checksums and
   * stops at the first corrupt record; a missing file replays as empty.
   */
  replay(): WalEntry[] {
    try {
      return decodeWalStream(readFileSync(this.walPath));
    } catch {
      return []; // no log yet — nothing to recover
    }
  }

  /**
   * Atomically reset the log after a successful flush: close the handle,
   * rename walPath -> walPath.old, write a fresh empty file, best-effort
   * unlink of the .old segment, then reopen.
   */
  truncate(): void {
    if (this.fd !== null) {
      const fd = this.fd;
      this.fd = null;
      try {
        fsyncSync(fd);
        closeSync(fd);
      } catch {
        // best effort — the rename below is the real reset
      }
    }

    const oldPath = `${this.walPath}.old`;
    try {
      if (existsSync(this.walPath)) {
        renameSync(this.walPath, oldPath);
      }
      writeFileSync(this.walPath, Buffer.alloc(0)); // fresh empty log
      try {
        unlinkSync(oldPath); // best-effort cleanup
      } catch {
        // a lingering .old segment is harmless
      }
    } catch (err) {
      console.error(`[wal] truncate failed for ${this.walPath}:`, err);
    } finally {
      this.open(); // always leave the WAL usable
    }
  }

  /** Flush, fsync, and close the handle. Safe to call repeatedly. */
  close(): void {
    const fd = this.fd;
    if (fd === null) {
      return;
    }
    this.fd = null;
    try {
      fsyncSync(fd);
    } catch {
      // best effort
    }
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
  }

  /** Current log size in bytes (fs stat; 0 when the file is absent). */
  get sizeBytes(): number {
    try {
      return statSync(this.walPath).size;
    } catch {
      return 0;
    }
  }
}
