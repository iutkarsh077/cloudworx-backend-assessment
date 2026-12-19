import type { Config } from '../config.js';
import type { Price } from '../domain/types.js';
import { UpstreamError } from '../lib/errors.js';
import { fetchJson } from '../lib/http.js';
import { Deadline } from '../resilience/deadline.js';
import { type Priority, TokenBucketLimiter } from '../resilience/rateLimiter.js';
import { retry } from '../resilience/retry.js';
import { TtlCache } from '../resilience/ttlCache.js';

export interface PriceContext {
  country: string;
  customerGroup: string;
}

export type PriceLookup =
  | { status: 'ok' | 'stale'; price: Price; ageMs: number }
  | { status: 'unavailable'; reason: string };

const BATCH_SIZE = 50;

/**
 * Pricing (ERP) adapter. The ERP allows 5 requests per second for the whole service, so:
 * - prices are cached per (country, customer group, variant), shared by all users in that
 *   segment; the cache key never contains the user, and entitlement is checked by the caller
 *   before anything leaves the backend;
 * - cache misses are batched into one request per 50 codes;
 * - requests pass a client-side token bucket (4 rps by default) with an interactive lane that
 *   jumps ahead of background work, and fail fast when no slot frees up within the deadline.
 */
export class PricingClient {
  readonly system = 'pricing';
  private readonly cache: TtlCache<Price>;
  private readonly limiter: TokenBucketLimiter;
  private readonly inFlight = new Map<string, Promise<Price | undefined>>();

  constructor(private readonly config: Config['pricing']) {
    this.cache = new TtlCache('pricing', config.ttlMs, config.staleTtlMs);
    this.limiter = new TokenBucketLimiter('pricing', config.requestsPerSecond, config.burst);
  }

  async getPrices(
    codes: string[],
    context: PriceContext,
    deadline: Deadline,
    priority: Priority = 'interactive',
  ): Promise<Map<string, PriceLookup>> {
    const unique = [...new Set(codes)];
    const result = new Map<string, PriceLookup>();
    const stale = new Map<string, { price: Price; ageMs: number }>();
    const waiting = new Map<string, Promise<Price | undefined>>();
    const misses: string[] = [];

    for (const code of unique) {
      const key = this.key(context, code);
      const hit = this.cache.get(key);
      if (hit?.fresh) {
        result.set(code, { status: 'ok', price: hit.value, ageMs: hit.ageMs });
        continue;
      }
      if (hit) stale.set(code, { price: hit.value, ageMs: hit.ageMs });
      // Join a request that is already fetching this price (single-flight).
      const pending = this.inFlight.get(key);
      if (pending) waiting.set(code, pending);
      else misses.push(code);
    }

    for (let start = 0; start < misses.length; start += BATCH_SIZE) {
      const batch = misses.slice(start, start + BATCH_SIZE);
      const request = this.fetchBatch(batch, context, deadline, priority);
      for (const code of batch) {
        const key = this.key(context, code);
        const perCode = request.then((prices) => {
          const price = prices.find((candidate) => candidate.variantCode === code);
          if (price) this.cache.set(key, price);
          return price;
        });
        perCode.catch(() => undefined).finally(() => this.inFlight.delete(key));
        this.inFlight.set(key, perCode);
        waiting.set(code, perCode);
      }
    }

    await Promise.all(
      [...waiting].map(async ([code, promise]) => {
        try {
          const price = await promise;
          result.set(code, price ? { status: 'ok', price, ageMs: 0 } : { status: 'unavailable', reason: 'no_price_in_erp' });
        } catch (error) {
          const old = stale.get(code);
          const reason = error instanceof UpstreamError ? error.code : 'error';
          result.set(code, old ? { status: 'stale', ...old } : { status: 'unavailable', reason });
        }
      }),
    );
    return result;
  }

  private key(context: PriceContext, code: string): string {
    return `${context.country}:${context.customerGroup}:${code}`;
  }

  private async fetchBatch(
    codes: string[],
    context: PriceContext,
    deadline: Deadline,
    priority: Priority,
  ): Promise<Price[]> {
    return retry(
      async () => {
        await this.limiter.acquire(priority, deadline.remaining());
        const query = new URLSearchParams({
          variants: codes.join(','),
          country: context.country,
          customerGroup: context.customerGroup,
        });
        // Service-to-service call: the ERP trusts the BFF (client credentials), and the BFF
        // has already decided whether this user may see what comes back.
        const body = await fetchJson<{ prices: Price[] }>(this.system, `${this.config.baseUrl}/v1/prices?${query}`, {
          signal: deadline.signal(this.config.timeoutMs),
        });
        return body.prices;
      },
      { policy: this.config.retry, deadline },
    );
  }
}
