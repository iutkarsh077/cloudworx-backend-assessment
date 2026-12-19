import { type Clock, systemClock } from '../lib/clock.js';
import { UpstreamError } from '../lib/errors.js';

export type BreakerState = 'closed' | 'open' | 'half_open';

export interface BreakerOptions {
  /** Number of most recent calls considered. */
  windowSize: number;
  /** Do not trip before this many calls are in the window. */
  minCalls: number;
  /** Trip when failures / calls in the window reach this ratio. */
  failureRateThreshold: number;
  /** How long to stay open before letting one trial call through. */
  openMs: number;
}

/**
 * Count-based sliding-window circuit breaker.
 *
 * The sizing tool fails ~20% of requests in normal operation, so a "N consecutive failures"
 * breaker would either never trip or trip on noise. A failure *rate* over a window separates
 * normal flakiness (20%) from an outage (near 100%).
 */
export class CircuitBreaker {
  private outcomes: boolean[] = [];
  private state: BreakerState = 'closed';
  private openedAt = 0;
  private trialInFlight = false;

  constructor(
    readonly system: string,
    private readonly options: BreakerOptions,
    private readonly clock: Clock = systemClock,
    private readonly onStateChange?: (from: BreakerState, to: BreakerState) => void,
  ) {}

  getState(): BreakerState {
    if (this.state === 'open' && this.clock.now() - this.openedAt >= this.options.openMs) {
      this.transition('half_open');
    }
    return this.state;
  }

  /** Milliseconds until the breaker will allow a trial call (0 when it already does). */
  retryAfterMs(): number {
    if (this.getState() !== 'open') return 0;
    return Math.max(0, this.options.openMs - (this.clock.now() - this.openedAt));
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    const state = this.getState();
    if (state === 'open' || (state === 'half_open' && this.trialInFlight)) {
      throw new UpstreamError(this.system, 'circuit_open', `${this.system} circuit is open`, {
        retryable: false,
        retryAfterMs: this.retryAfterMs(),
      });
    }
    const isTrial = state === 'half_open';
    if (isTrial) this.trialInFlight = true;
    try {
      const result = await fn();
      this.record(true, isTrial);
      return result;
    } catch (error) {
      // A 4xx-style "not found" or a timeout we imposed both count; only our own breaker
      // rejection is excluded (it never reaches here).
      this.record(false, isTrial);
      throw error;
    } finally {
      if (isTrial) this.trialInFlight = false;
    }
  }

  private record(success: boolean, isTrial: boolean): void {
    if (isTrial) {
      if (success) {
        this.outcomes = [];
        this.transition('closed');
      } else {
        this.trip();
      }
      return;
    }
    this.outcomes.push(success);
    if (this.outcomes.length > this.options.windowSize) this.outcomes.shift();
    const failures = this.outcomes.filter((ok) => !ok).length;
    if (
      this.state === 'closed' &&
      this.outcomes.length >= this.options.minCalls &&
      failures / this.outcomes.length >= this.options.failureRateThreshold
    ) {
      this.trip();
    }
  }

  private trip(): void {
    this.openedAt = this.clock.now();
    this.transition('open');
  }

  private transition(to: BreakerState): void {
    if (this.state === to) return;
    const from = this.state;
    this.state = to;
    this.onStateChange?.(from, to);
  }
}
