import type { RetryPolicy } from '../config.js';
import { sleep } from '../lib/clock.js';
import { UpstreamError } from '../lib/errors.js';
import type { Deadline } from './deadline.js';

export interface RetryOptions {
  policy: RetryPolicy;
  deadline: Deadline;
  onRetry?: (attempt: number, error: unknown, delayMs: number) => void;
}

/** Full-jitter exponential backoff: random(0, min(max, base * 2^attempt)). */
export function backoffDelay(policy: RetryPolicy, attempt: number, random = Math.random): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  return Math.round(random() * ceiling);
}

const isRetryable = (error: unknown): boolean =>
  error instanceof UpstreamError ? error.retryable : true;

/**
 * Retry `fn` with backoff, but never past the deadline: a retry that cannot finish in time is
 * not attempted. A server-provided Retry-After wins over the computed delay.
 */
export async function retry<T>(fn: (attempt: number) => Promise<T>, options: RetryOptions): Promise<T> {
  const { policy, deadline } = options;
  let lastError: unknown;
  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (attempt === policy.maxAttempts || !isRetryable(error)) break;
      const retryAfter = error instanceof UpstreamError ? error.options.retryAfterMs : undefined;
      const delay = retryAfter ?? backoffDelay(policy, attempt);
      // Leave room for the next attempt itself; otherwise give up and let the caller degrade.
      if (delay >= deadline.remaining() - 10) break;
      options.onRetry?.(attempt, error, delay);
      await sleep(delay);
    }
  }
  throw lastError;
}
