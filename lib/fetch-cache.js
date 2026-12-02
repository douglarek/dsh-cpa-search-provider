/**
 * TTL cache for completed fetches.
 *
 * A render through the desktop browser costs seconds, so an identical URL
 * inside the TTL window is answered from here. Truncated bodies and error
 * statuses are never cached: a caller that asked for more content must not
 * be pinned to a partial body.
 */

export class FetchCache {
  constructor({ ttlMs, maxEntries }) {
    this.ttlMs = ttlMs;
    this.maxEntries = Math.max(1, maxEntries);
    this.entries = new Map();
  }

  /** @param key - normalized request URL. @returns the cached result, if fresh. */
  get(key) {
    if (this.ttlMs <= 0) return undefined;
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (Date.now() - entry.storedAt > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  /** @param key - normalized request URL. @param value - a fetch provider result. */
  set(key, value) {
    if (this.ttlMs <= 0) return;
    if (value?.truncated) return;
    if (Number(value?.statusCode) >= 400) return;
    this.entries.delete(key);
    this.entries.set(key, { value, storedAt: Date.now() });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      this.entries.delete(oldest);
    }
  }

  clear() {
    this.entries.clear();
  }
}
