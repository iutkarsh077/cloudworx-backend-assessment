import { UpstreamError } from '../lib/errors.js';

export type Priority = 'interactive' | 'background';

interface Waiter {
  priority: Priority;
  resolve: () => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
}

/**
 * Token-bucket limiter with two priority lanes. Interactive work (a user waiting on the
 * sidebar) is always served before background work (cache warming, BOM refresh).
 *
 * A caller passes how long it is willing to wait; if no token frees up in time it gets a
 * `rate_limited` error immediately and can serve stale data instead of queueing forever.
 *
 * Production note: with several replicas the bucket must be shared (Redis + a Lua script,
 * or one replica owning the ERP lane). The per-process version is correct for one replica.
 */
export class TokenBucketLimiter {
  private tokens: number;
  private lastRefill = Date.now();
  private readonly queues: Record<Priority, Waiter[]> = { interactive: [], background: [] };
  private drainTimer: NodeJS.Timeout | undefined;

  constructor(
    readonly system: string,
    private readonly ratePerSecond: number,
    private readonly burst: number,
  ) {
    this.tokens = burst;
  }

  acquire(priority: Priority, maxWaitMs: number): Promise<void> {
    this.refill();
    if (this.queuedAhead(priority) === 0 && this.tokens >= 1) {
      this.tokens -= 1;
      return Promise.resolve();
    }
    // Estimate whether a token can arrive in time; fail fast instead of waiting in vain.
    const position = this.queuedAhead(priority) + 1;
    const expectedWait = ((position - this.tokens) / this.ratePerSecond) * 1000;
    if (expectedWait > maxWaitMs) {
      return Promise.reject(this.limitedError(expectedWait));
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        priority,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.remove(waiter);
          reject(this.limitedError(expectedWait));
        }, maxWaitMs),
      };
      this.queues[priority].push(waiter);
      this.scheduleDrain();
    });
  }

  private queuedAhead(priority: Priority): number {
    return priority === 'interactive'
      ? this.queues.interactive.length
      : this.queues.interactive.length + this.queues.background.length;
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = (now - this.lastRefill) / 1000;
    this.tokens = Math.min(this.burst, this.tokens + elapsed * this.ratePerSecond);
    this.lastRefill = now;
  }

  private scheduleDrain(): void {
    if (this.drainTimer) return;
    const msPerToken = 1000 / this.ratePerSecond;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = undefined;
      this.drain();
    }, Math.max(1, Math.ceil((1 - Math.min(this.tokens, 1)) * msPerToken)));
  }

  private drain(): void {
    this.refill();
    while (this.tokens >= 1) {
      const next = this.queues.interactive.shift() ?? this.queues.background.shift();
      if (!next) break;
      clearTimeout(next.timer);
      this.tokens -= 1;
      next.resolve();
    }
    if (this.queues.interactive.length + this.queues.background.length > 0) this.scheduleDrain();
  }

  private remove(waiter: Waiter): void {
    const queue = this.queues[waiter.priority];
    const index = queue.indexOf(waiter);
    if (index >= 0) queue.splice(index, 1);
  }

  private limitedError(expectedWaitMs: number): UpstreamError {
    return new UpstreamError(this.system, 'rate_limited', `${this.system} request budget exhausted`, {
      retryable: false,
      retryAfterMs: Math.ceil(expectedWaitMs),
    });
  }
}
