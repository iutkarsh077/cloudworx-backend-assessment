import type { TtlCache } from './ttlCache.js';

export type Freshness = 'fresh' | 'stale';

export interface Fetched<T> {
  data: T;
  freshness: Freshness;
  fetchedAt: string;
  ageMs: number;
  /** Set when stale data is served because the refresh failed. */
  refreshError?: unknown;
}

/**
 * Read-through cache with stale-on-error:
 *  1. fresh hit  -> return it, no upstream call;
 *  2. miss/stale -> call upstream; on success cache and return fresh;
 *  3. upstream fails but a stale copy exists -> return it marked stale;
 *  4. otherwise rethrow so the caller can mark the section unavailable.
 */
export async function cachedCall<T>(
  cache: TtlCache<T>,
  key: string,
  load: () => Promise<T>,
): Promise<Fetched<T>> {
  const hit = cache.get(key);
  if (hit?.fresh) {
    return { data: hit.value, freshness: 'fresh', fetchedAt: new Date(hit.storedAt).toISOString(), ageMs: hit.ageMs };
  }
  try {
    const value = await load();
    cache.set(key, value);
    return { data: value, freshness: 'fresh', fetchedAt: new Date().toISOString(), ageMs: 0 };
  } catch (error) {
    if (hit) {
      return {
        data: hit.value,
        freshness: 'stale',
        fetchedAt: new Date(hit.storedAt).toISOString(),
        ageMs: hit.ageMs,
        refreshError: error,
      };
    }
    throw error;
  }
}
