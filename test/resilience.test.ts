import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/lib/clock.js';
import { UpstreamError } from '../src/lib/errors.js';
import { cachedCall } from '../src/resilience/cachedCall.js';
import { CircuitBreaker } from '../src/resilience/circuitBreaker.js';
import { Deadline } from '../src/resilience/deadline.js';
import { TokenBucketLimiter } from '../src/resilience/rateLimiter.js';
import { backoffDelay, retry } from '../src/resilience/retry.js';
import { TtlCache } from '../src/resilience/ttlCache.js';

const fail = () => Promise.reject(new UpstreamError('test', 'http_error', 'boom', { status: 503 }));
const ok = () => Promise.resolve('ok');

describe('circuit breaker', () => {
  const options = { windowSize: 10, minCalls: 5, failureRateThreshold: 0.5, openMs: 1_000 };

  it('tolerates the normal 20% failure rate', async () => {
    const breaker = new CircuitBreaker('sizing', options, new ManualClock());
    for (let i = 0; i < 50; i++) await breaker.execute(i % 5 === 0 ? fail : ok).catch(() => undefined);
    expect(breaker.getState()).toBe('closed');
  });

  it('opens on an outage, then lets one trial through after the cool-down', async () => {
    const clock = new ManualClock();
    const breaker = new CircuitBreaker('sizing', options, clock);
    for (let i = 0; i < 5; i++) await breaker.execute(fail).catch(() => undefined);
    expect(breaker.getState()).toBe('open');
    await expect(breaker.execute(ok)).rejects.toMatchObject({ code: 'circuit_open' });

    clock.advance(1_000);
    expect(breaker.getState()).toBe('half_open');
    await expect(breaker.execute(ok)).resolves.toBe('ok');
    expect(breaker.getState()).toBe('closed');
  });

  it('re-opens when the trial call fails', async () => {
    const clock = new ManualClock();
    const breaker = new CircuitBreaker('sizing', options, clock);
    for (let i = 0; i < 5; i++) await breaker.execute(fail).catch(() => undefined);
    clock.advance(1_000);
    await breaker.execute(fail).catch(() => undefined);
    expect(breaker.getState()).toBe('open');
  });
});

describe('retry with backoff', () => {
  it('retries retryable errors until success', async () => {
    let attempts = 0;
    const result = await retry(
      async () => {
        attempts++;
        if (attempts < 3) throw new UpstreamError('x', 'timeout', 'slow');
        return 'done';
      },
      { policy: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 }, deadline: new Deadline(1_000) },
    );
    expect(result).toBe('done');
    expect(attempts).toBe(3);
  });

  it('does not retry errors that will not change (4xx, open circuit)', async () => {
    let attempts = 0;
    await expect(
      retry(
        async () => {
          attempts++;
          throw new UpstreamError('x', 'circuit_open', 'open', { retryable: false });
        },
        { policy: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 2 }, deadline: new Deadline(1_000) },
      ),
    ).rejects.toMatchObject({ code: 'circuit_open' });
    expect(attempts).toBe(1);
  });

  it('gives up rather than sleeping past the deadline', async () => {
    let attempts = 0;
    const started = Date.now();
    await expect(
      retry(
        async () => {
          attempts++;
          throw new UpstreamError('x', 'rate_limited', 'slow down', { retryable: true, retryAfterMs: 5_000 });
        },
        { policy: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 2 }, deadline: new Deadline(200) },
      ),
    ).rejects.toMatchObject({ code: 'rate_limited' });
    expect(attempts).toBe(1);
    expect(Date.now() - started).toBeLessThan(100);
  });

  it('grows the backoff ceiling exponentially up to the cap', () => {
    const policy = { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 1_000 };
    const max = () => 1; // the top of the jitter range
    expect([1, 2, 3, 4, 5].map((attempt) => backoffDelay(policy, attempt, max))).toEqual([100, 200, 400, 800, 1_000]);
  });
});

describe('TTL cache with stale fallback', () => {
  it('serves fresh, then stale on failure, then drops after the stale window', async () => {
    const clock = new ManualClock();
    const cache = new TtlCache<string>('t', 100, 1_000, 10, clock);
    expect(await cachedCall(cache, 'k', async () => 'v1')).toMatchObject({ data: 'v1', freshness: 'fresh' });
    clock.advance(500);
    expect(await cachedCall(cache, 'k', fail)).toMatchObject({ data: 'v1', freshness: 'stale', ageMs: 500 });
    clock.advance(1_000);
    await expect(cachedCall(cache, 'k', fail)).rejects.toBeInstanceOf(UpstreamError);
  });

  it('does not call upstream while the entry is fresh', async () => {
    const cache = new TtlCache<string>('t', 10_000, 0);
    let calls = 0;
    const load = async () => `v${++calls}`;
    await cachedCall(cache, 'k', load);
    await cachedCall(cache, 'k', load);
    expect(calls).toBe(1);
  });

  it('evicts the oldest entry beyond its capacity', () => {
    const cache = new TtlCache<number>('t', 10_000, 0, 2);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('c')?.value).toBe(3);
  });
});

describe('token bucket limiter', () => {
  it('fails fast when no slot will free up before the caller gives up', async () => {
    const limiter = new TokenBucketLimiter('pricing', 5, 1);
    await limiter.acquire('interactive', 100);
    const started = Date.now();
    await expect(limiter.acquire('interactive', 50)).rejects.toMatchObject({ code: 'rate_limited' });
    expect(Date.now() - started).toBeLessThan(30);
  });

  it('serves interactive requests before queued background work', async () => {
    const limiter = new TokenBucketLimiter('pricing', 20, 1);
    await limiter.acquire('background', 1_000);
    const order: string[] = [];
    const background = limiter.acquire('background', 1_000).then(() => order.push('background'));
    const interactive = limiter.acquire('interactive', 1_000).then(() => order.push('interactive'));
    await Promise.all([background, interactive]);
    expect(order).toEqual(['interactive', 'background']);
  });

  it('never exceeds the configured rate', async () => {
    const limiter = new TokenBucketLimiter('pricing', 10, 1);
    const started = Date.now();
    await Promise.all(Array.from({ length: 6 }, () => limiter.acquire('interactive', 2_000)));
    // 1 immediate + 5 more at 10/s takes at least ~500 ms.
    expect(Date.now() - started).toBeGreaterThanOrEqual(450);
  });
});
