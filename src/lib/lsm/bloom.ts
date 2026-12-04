/**
 * IgnisDB LSM-Tree architecture port (github.com/buraksocial/IgnisDB) — bloom filter.
 * Telegram-backed variant for OnyxBase V7 'Ignis'.
 *
 * Port of IgnisDB v2 (github.com/buraksocial/IgnisDB) bloom.py — probabilistic set
 * membership, ~1% FP rate.
 *
 * Space-efficient probabilistic set membership: several hash functions map each
 * key to bit positions. False positives are possible, false negatives are not.
 *
 * Documented deviations from the Python original:
 * - Bit storage uses ceil(size / 8) bytes (Python used size // 8 + 1; both cover
 *   every bit position, ceil is the tight bound).
 * - hash() takes the first 4 SHA-256 digest bytes little-endian (readUInt32LE)
 *   mod size instead of Python's first-8-bytes mod — avoids BigInt while keeping
 *   a well-distributed value, so bloom behavior is equivalent in practice.
 */

import { createHash } from 'node:crypto';

export class BloomFilter {
  /** Number of bit positions (m). */
  size: number;
  /** Number of hash probes per key (k). */
  hashCount: number;
  /** Bit storage — ceil(size / 8) bytes, bit (pos % 8) of byte (pos / 8). */
  bits: Uint8Array;
  /** Number of keys added (private; surfaced via serialize()/memoryUsage). */
  private count: number;

  constructor(expectedItems: number = 10000, fpRate: number = 0.01) {
    // Optimal bit count: m = -(n * ln(p)) / (ln(2)^2)
    this.size = Math.max(
      64,
      Math.floor((-expectedItems * Math.log(fpRate)) / (Math.log(2) ** 2)),
    );
    // Optimal probe count: k = (m / n) * ln(2)
    this.hashCount = Math.max(
      1,
      Math.floor((this.size / Math.max(1, expectedItems)) * Math.log(2)),
    );
    this.bits = new Uint8Array(Math.ceil(this.size / 8));
    this.count = 0;
  }

  /** Create a bloom filter pre-populated with `keys`. */
  static fromKeys(keys: Buffer[], expectedItems?: number, fpRate: number = 0.01): BloomFilter {
    const bf = new BloomFilter(expectedItems ?? keys.length, fpRate);
    for (const key of keys) {
      bf.add(key);
    }
    return bf;
  }

  /**
   * SHA-256 of (4-byte little-endian seed prefix + key); first 4 digest bytes
   * little-endian, mod size. (See header note for the 8-byte deviation.)
   */
  hash(key: Buffer, seed: number): number {
    const seedPrefix = Buffer.alloc(4);
    seedPrefix.writeUInt32LE(seed >>> 0, 0);
    const digest = createHash('sha256').update(seedPrefix).update(key).digest();
    return digest.readUInt32LE(0) % this.size;
  }

  /** Add a key (sets hashCount bits). */
  add(key: Buffer): void {
    for (let i = 0; i < this.hashCount; i++) {
      const pos = this.hash(key, i);
      this.bits[pos >>> 3] |= 1 << (pos & 7);
    }
    this.count += 1;
  }

  /** True if the key might be present; false means definitely absent. */
  mightContain(key: Buffer): boolean {
    for (let i = 0; i < this.hashCount; i++) {
      const pos = this.hash(key, i);
      if ((this.bits[pos >>> 3] & (1 << (pos & 7))) === 0) {
        return false;
      }
    }
    return true;
  }

  /** Serialize: [size: UInt32LE][hashCount: UInt32LE][count: UInt32LE][bits]. */
  serialize(): Buffer {
    const out = Buffer.alloc(12 + this.bits.length);
    out.writeUInt32LE(this.size, 0);
    out.writeUInt32LE(this.hashCount, 4);
    out.writeUInt32LE(this.count, 8);
    out.set(this.bits, 12);
    return out;
  }

  /**
   * Inverse of serialize(). Mirrors Python's cls.__new__ bypass of __init__
   * (the constructor's size formula is not re-run; stored parameters win).
   */
  static deserialize(data: Buffer): BloomFilter {
    if (data.length < 12) {
      throw new Error('BloomFilter.deserialize: need at least 12 header bytes');
    }
    const size = data.readUInt32LE(0);
    const hashCount = data.readUInt32LE(4);
    const count = data.readUInt32LE(8);
    const bf = Object.create(BloomFilter.prototype) as BloomFilter;
    bf.size = size;
    bf.hashCount = hashCount;
    bf.count = count;
    bf.bits = new Uint8Array(data.subarray(12));
    return bf;
  }

  /** Memory usage in bytes (bits + 12-byte header overhead). */
  get memoryUsage(): number {
    return this.bits.length + 12;
  }
}
