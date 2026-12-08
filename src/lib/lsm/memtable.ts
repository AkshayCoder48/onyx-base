/**
 * IgnisDB LSM-Tree architecture port (github.com/buraksocial/IgnisDB) — memtable.
 * Telegram-backed variant for OnyxBase V7 'Ignis'.
 *
 * Port of IgnisDB v2 (github.com/buraksocial/IgnisDB) memtable.py — SkipList:
 * the sorted in-memory structure behind the MemTable. O(log n) average-case
 * put/get/delete, byte-wise (Buffer.compare) key ordering, sorted iteration
 * for SSTable flushes.
 *
 * Semantics mirrored exactly from Python:
 * - MAX_LEVEL 16, P 0.25; randomLevel() flips coins while rand() < P.
 * - Accounting: insert adds key.length + value.length, in-place update adds
 *   value delta only, delete subtracts key.length + current value length.
 * - items()/keys()/rangeIter() yield strictly ascending key order;
 *   rangeIter is inclusive of both endpoints.
 */

/** Maximum forward-pointer height (Python: SkipList.MAX_LEVEL). */
export const MAX_LEVEL = 16;
/** Probability factor for level generation (Python: SkipList.P). */
export const P = 0.25;

/**
 * A skip-list node. Non-header nodes always carry key/value buffers; the
 * header node carries key = null / value = null and a full-height forward
 * array (entries may be null).
 */
export interface SkipListNode {
  key: Buffer | null;
  value: Buffer | null;
  forward: (SkipListNode | null)[];
}

function makeNode(key: Buffer | null, value: Buffer | null, level: number): SkipListNode {
  return {
    key,
    value,
    forward: new Array<SkipListNode | null>(level + 1).fill(null),
  };
}

export class SkipList {
  private header: SkipListNode;
  private level: number;
  private _size: number;
  private _bytes: number;

  constructor() {
    this.header = makeNode(null, null, MAX_LEVEL);
    this.level = 0;
    this._size = 0;
    this._bytes = 0;
  }

  /** Generate a random level for a new node (coin flips at probability P). */
  randomLevel(): number {
    let lvl = 0;
    while (Math.random() < P && lvl < MAX_LEVEL) {
      lvl += 1;
    }
    return lvl;
  }

  /** Insert or update a key-value pair. */
  put(key: Buffer, value: Buffer): void {
    // update[i] = predecessor at level i. Python prefilled with None and
    // backfilled header levels above `level`; seeding every slot with the
    // header is equivalent for every slot that is ever read.
    const update: SkipListNode[] = new Array<SkipListNode>(MAX_LEVEL + 1).fill(this.header);
    let current: SkipListNode = this.header;

    for (let i = this.level; i >= 0; i--) {
      let next: SkipListNode | null = current.forward[i];
      while (next !== null && next.key !== null && Buffer.compare(next.key, key) < 0) {
        current = next;
        next = current.forward[i];
      }
      update[i] = current;
    }

    const candidate: SkipListNode | null = current.forward[0];

    if (candidate !== null && candidate.key !== null && Buffer.compare(candidate.key, key) === 0) {
      // Update existing key: only the value-length delta is accounted.
      const oldValue = candidate.value;
      this._bytes += value.length - (oldValue !== null ? oldValue.length : 0);
      candidate.value = value;
      return;
    }

    // Insert new node.
    const newLevel = this.randomLevel();
    if (newLevel > this.level) {
      for (let i = this.level + 1; i <= newLevel; i++) {
        update[i] = this.header;
      }
      this.level = newLevel;
    }

    const newNode = makeNode(key, value, newLevel);
    for (let i = 0; i <= newLevel; i++) {
      newNode.forward[i] = update[i].forward[i];
      update[i].forward[i] = newNode;
    }

    this._size += 1;
    this._bytes += key.length + value.length;
  }

  /** Get the value for a key, or null if not found. */
  get(key: Buffer): Buffer | null {
    let current: SkipListNode = this.header;
    for (let i = this.level; i >= 0; i--) {
      let next: SkipListNode | null = current.forward[i];
      while (next !== null && next.key !== null && Buffer.compare(next.key, key) < 0) {
        current = next;
        next = current.forward[i];
      }
    }
    const candidate: SkipListNode | null = current.forward[0];
    if (candidate !== null && candidate.key !== null && Buffer.compare(candidate.key, key) === 0) {
      return candidate.value;
    }
    return null;
  }

  /** Delete a key. Returns true if the key was found and unlinked. */
  delete(key: Buffer): boolean {
    const update: SkipListNode[] = new Array<SkipListNode>(MAX_LEVEL + 1).fill(this.header);
    let current: SkipListNode = this.header;

    for (let i = this.level; i >= 0; i--) {
      let next: SkipListNode | null = current.forward[i];
      while (next !== null && next.key !== null && Buffer.compare(next.key, key) < 0) {
        current = next;
        next = current.forward[i];
      }
      update[i] = current;
    }

    const target: SkipListNode | null = current.forward[0];
    if (target === null || target.key === null || Buffer.compare(target.key, key) !== 0) {
      return false;
    }

    for (let i = 0; i <= this.level; i++) {
      if (update[i].forward[i] !== target) {
        break;
      }
      update[i].forward[i] = target.forward[i] ?? null;
    }

    // Lower the list level while the top lanes are empty.
    while (this.level > 0 && this.header.forward[this.level] === null) {
      this.level -= 1;
    }

    this._size -= 1;
    this._bytes -= key.length + (target.value !== null ? target.value.length : 0);
    return true;
  }

  /** Check whether a key exists. */
  contains(key: Buffer): boolean {
    return this.get(key) !== null;
  }

  /** Iterate over all key-value pairs in ascending key order. */
  *items(): IterableIterator<[Buffer, Buffer]> {
    let current: SkipListNode | null = this.header.forward[0];
    while (current !== null) {
      if (current.key !== null && current.value !== null) {
        yield [current.key, current.value];
      }
      current = current.forward[0];
    }
  }

  /** Iterate over all keys in ascending key order. */
  *keys(): IterableIterator<Buffer> {
    let current: SkipListNode | null = this.header.forward[0];
    while (current !== null) {
      if (current.key !== null) {
        yield current.key;
      }
      current = current.forward[0];
    }
  }

  /**
   * Iterate over keys in [startKey, endKey] — inclusive of both endpoints
   * (Python yielded while current.key <= end_key).
   */
  *rangeIter(
    startKey?: Buffer | null,
    endKey?: Buffer | null,
  ): IterableIterator<[Buffer, Buffer]> {
    let current: SkipListNode | null;

    if (startKey != null) {
      // Find the first node whose key is >= startKey.
      let node: SkipListNode = this.header;
      for (let i = this.level; i >= 0; i--) {
        let next: SkipListNode | null = node.forward[i];
        while (next !== null && next.key !== null && Buffer.compare(next.key, startKey) < 0) {
          node = next;
          next = node.forward[i];
        }
      }
      current = node.forward[0];
    } else {
      current = this.header.forward[0];
    }

    while (current !== null) {
      if (current.key !== null && current.value !== null) {
        if (endKey != null && Buffer.compare(current.key, endKey) > 0) {
          break;
        }
        yield [current.key, current.value];
      }
      current = current.forward[0];
    }
  }

  /** Number of live entries (Python: __len__). */
  get length(): number {
    return this._size;
  }

  /** Approximate memory usage in bytes (Python: SkipList.size). */
  get sizeBytes(): number {
    return this._bytes;
  }

  /** Clear all entries. */
  clear(): void {
    this.header = makeNode(null, null, MAX_LEVEL);
    this.level = 0;
    this._size = 0;
    this._bytes = 0;
  }
}
