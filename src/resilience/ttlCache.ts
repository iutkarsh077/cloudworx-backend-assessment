import { type Clock, systemClock } from '../lib/clock.js';

export interface CacheHit<V> {
  value: V;
  /** True while the entry is younger than the TTL. */
  fresh: boolean;
  ageMs: number;
  storedAt: number;
}

/**
 * In-process TTL cache with a "stale window": after the TTL an entry is no longer fresh,
 * but can still be served (marked stale) when the upstream system fails.
 *
 * Production note: shared, non-personal data (catalogue, sizing results, prices per
 * country and customer group) would live in Redis so all replicas share it. The interface
 * is deliberately small so a Redis-backed implementation is a drop-in.
 */
export class TtlCache<V> {
  private readonly entries = new Map<string, { value: V; storedAt: number }>();

  constructor(
    readonly name: string,
    private readonly ttlMs: number,
    private readonly staleTtlMs: number,
    private readonly maxEntries = 10_000,
    private readonly clock: Clock = systemClock,
  ) {}

  get(key: string): CacheHit<V> | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const ageMs = this.clock.now() - entry.storedAt;
    if (ageMs > this.ttlMs + this.staleTtlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return { value: entry.value, fresh: ageMs <= this.ttlMs, ageMs, storedAt: entry.storedAt };
  }

  set(key: string, value: V): void {
    // Re-insert to move the key to the end (most recently written) for simple LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, { value, storedAt: this.clock.now() });
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
