import { createHash } from 'node:crypto';
import type { Config } from '../config.js';
import type { Principal, SizingInput, SizingResult } from '../domain/types.js';
import { logger } from '../lib/logger.js';
import { fetchJson } from '../lib/http.js';
import { CircuitBreaker } from '../resilience/circuitBreaker.js';
import { Deadline } from '../resilience/deadline.js';
import { type Priority, TokenBucketLimiter } from '../resilience/rateLimiter.js';
import { retry } from '../resilience/retry.js';
import { type CacheHit, TtlCache } from '../resilience/ttlCache.js';

/** Stable cache key for a sizing request: same motor data, same answer. */
export function sizingKey(input: SizingInput): string {
  const canonical = JSON.stringify([input.powerKw, input.voltageV, input.duty]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/**
 * Sizing tool adapter: slow (1-6 s in reality), flaky, limited to 20 rps for the whole
 * service, and called with the user's delegated token.
 *
 * - Results are cached by input hash: a sizing run is a pure function of its input (assumption
 *   stated in the design doc), so a shared cache is safe and saves most calls.
 * - Calls for the same input are de-duplicated while in flight (single-flight), so ten users
 *   opening the same drive cost one sizing run.
 * - Order of wrapping: limiter -> retry -> breaker -> HTTP. Every attempt is recorded by the
 *   breaker; once it opens, retries stop immediately.
 */
export class SizingClient {
  readonly system = 'sizing';
  readonly breaker: CircuitBreaker;
  private readonly cache: TtlCache<SizingResult>;
  private readonly limiter: TokenBucketLimiter;
  private readonly inFlight = new Map<string, Promise<SizingResult>>();

  constructor(private readonly config: Config['sizing']) {
    this.cache = new TtlCache('sizing', config.ttlMs, config.staleTtlMs);
    this.breaker = new CircuitBreaker('sizing', config.breaker, undefined, (from, to) =>
      logger.warn('circuit breaker state change', { system: 'sizing', from, to }),
    );
    // Stay safely under the vendor's 20 rps for the whole service.
    this.limiter = new TokenBucketLimiter('sizing', 18, 18);
  }

  cached(input: SizingInput): CacheHit<SizingResult> | undefined {
    return this.cache.get(sizingKey(input));
  }

  remember(input: SizingInput, result: SizingResult): void {
    this.cache.set(sizingKey(input), result);
  }

  /**
   * Start (or join) a sizing run. The returned promise is not bound to any HTTP request, so a
   * run that outlives the sidebar's 1 s budget still completes, fills the cache and is pushed
   * to the panel over SSE.
   */
  run(
    input: SizingInput,
    principal: Principal,
    options: { budgetMs: number; priority: Priority },
  ): Promise<SizingResult> {
    const key = sizingKey(input);
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const deadline = new Deadline(options.budgetMs);
    const promise = (async () => {
      await this.limiter.acquire(options.priority, Math.min(500, deadline.remaining()));
      const result = await retry(
        () =>
          this.breaker.execute(() =>
            fetchJson<SizingResult>(this.system, `${this.config.baseUrl}/v1/size`, {
              method: 'POST',
              // Delegated: the sizing tool sees the end user, so its own audit and
              // licensing stay correct. In production this is an on-behalf-of token.
              headers: { authorization: `Bearer ${principal.token}` },
              body: { powerKw: input.powerKw, voltageV: input.voltageV, duty: input.duty },
              signal: deadline.signal(this.config.timeoutMs),
            }),
          ),
        {
          policy: this.config.retry,
          deadline,
          onRetry: (attempt, error) =>
            logger.debug('retrying sizing call', { attempt, error: (error as Error).message }),
        },
      );
      this.cache.set(key, result);
      return result;
    })().finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, promise);
    return promise;
  }
}
