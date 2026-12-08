/**
 * IgnisDB LSM-Tree architecture port (github.com/buraksocial/IgnisDB) — tiered cache.
 * Telegram-backed variant for OnyxBase V7 'Ignis'.
 *
 * Port of IgnisDB v2 (github.com/buraksocial/IgnisDB) cache.py — TieredCache:
 * fixed-RAM-budget LRU hot cache with byte accounting (the warm tier is the
 * OS page cache / Telegram blob cache; this class owns the hot tier).
 *
 * Documented deviations from the Python original:
 * - Python keyed its OrderedDict by bytes (value equality). JS Maps use object
 *   identity, so keys are normalized internally to hex strings while the
 *   public API stays Buffer-based — same observable semantics as Python.
 * - Python skipped items costing more than max_bytes / 10; this port skips
 *   only items whose cost exceeds the whole budget (they could never fit).
 * - Python's access_stats / hit-rate fields are folded into stats(); an
 *   `evictions` counter is added. JS is single-threaded — the lock is dropped.
 * - Costs are pluggable via the costOf hook (default: key + value bytes).
 */

interface CacheEntry {
  /** Original caller-supplied key (for cost accounting). */
  key: Buffer;
  value: unknown;
}

/** Default cost: key bytes + value bytes (raw for Buffers, JSON otherwise). */
function defaultCostOf(key: Buffer, value: unknown): number {
  if (Buffer.isBuffer(value)) {
    return key.length + value.length;
  }
  return key.length + Buffer.byteLength(JSON.stringify(value ?? null));
}

export class TieredCache {
  private readonly maxBytes: number;
  private readonly costOf: (key: Buffer, value: unknown) => number;
  /** LRU store: Map iteration order = recency order (oldest first). */
  private readonly entries: Map<string, CacheEntry>;
  private totalBytes: number;
  private hits: number;
  private misses: number;
  private evictions: number;

  constructor(
    maxBytes: number = 64 * 1024 * 1024,
    costOf?: (key: Buffer, value: unknown) => number,
  ) {
    this.maxBytes = maxBytes;
    this.costOf = costOf ?? defaultCostOf;
    this.entries = new Map<string, CacheEntry>();
    this.totalBytes = 0;
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
  }

  /** Get a value; refreshes LRU recency. Returns null on a miss. */
  get(key: Buffer): unknown | null {
    const internalKey = key.toString('hex');
    const entry = this.entries.get(internalKey);
    if (entry === undefined) {
      this.misses += 1;
      return null;
    }
    // LRU recency: delete + re-insert makes this key the most recently used.
    this.entries.delete(internalKey);
    this.entries.set(internalKey, entry);
    this.hits += 1;
    return entry.value;
  }

  /** Put a value, evicting least-recently-used entries until the budget fits. */
  put(key: Buffer, value: unknown): void {
    const cost = this.costOf(key, value);

    // A single entry that can never fit within the budget is skipped outright
    // (store nothing rather than evicting everything for a hopeless insert).
    if (cost > this.maxBytes) {
      return;
    }

    const internalKey = key.toString('hex');
    const existing = this.entries.get(internalKey);
    if (existing !== undefined) {
      // Replace in place: drop the old accounting, re-insert below for recency.
      this.totalBytes -= this.costOf(existing.key, existing.value);
      this.entries.delete(internalKey);
    }

    // Evict least-recently-used entries (oldest recency) until it fits.
    while (this.totalBytes + cost > this.maxBytes && this.entries.size > 0) {
      this.evictColdest();
    }

    this.entries.set(internalKey, { key, value });
    this.totalBytes += cost;
  }

  /**
   * Snapshot of the current keys (original Buffers, recency order oldest
   * first). Used by callers that need to invalidate by prefix (e.g. an LSM
   * collection drop sweeping its keys out of the hot tier).
   */
  keys(): Buffer[] {
    const out: Buffer[] = [];
    for (const entry of this.entries.values()) out.push(entry.key);
    return out;
  }

  /** Remove a key. Returns true if it was present. */
  delete(key: Buffer): boolean {
    const internalKey = key.toString('hex');
    const entry = this.entries.get(internalKey);
    if (entry === undefined) {
      return false;
    }
    this.totalBytes -= this.costOf(entry.key, entry.value);
    this.entries.delete(internalKey);
    return true;
  }

  /** Evict the least recently used entry (first in Map iteration order). */
  private evictColdest(): void {
    const internalKey = this.firstKey();
    if (internalKey === null) {
      return;
    }
    const entry = this.entries.get(internalKey);
    if (entry !== undefined) {
      this.totalBytes -= this.costOf(entry.key, entry.value);
      this.evictions += 1;
    }
    this.entries.delete(internalKey);
  }

  /** First (oldest-recency) internal key, or null when empty. */
  private firstKey(): string | null {
    for (const internalKey of this.entries.keys()) {
      return internalKey;
    }
    return null;
  }

  /** Return cache statistics. */
  stats(): {
    hits: number;
    misses: number;
    entries: number;
    bytes: number;
    evictions: number;
    maxBytes: number;
  } {
    return {
      hits: this.hits,
      misses: this.misses,
      entries: this.entries.size,
      bytes: this.totalBytes,
      evictions: this.evictions,
      maxBytes: this.maxBytes,
    };
  }
}
