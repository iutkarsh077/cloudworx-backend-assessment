import { UpstreamError } from '../lib/errors.js';

/** A point in time by which work must finish. Passed down so nested calls share one budget. */
export class Deadline {
  private readonly at: number;

  constructor(budgetMs: number) {
    this.at = Date.now() + budgetMs;
  }

  remaining(): number {
    return Math.max(0, this.at - Date.now());
  }

  expired(): boolean {
    return this.remaining() <= 0;
  }

  /** A signal that aborts at the deadline, or earlier if `capMs` is smaller. */
  signal(capMs = Infinity): AbortSignal {
    return AbortSignal.timeout(Math.max(1, Math.min(this.remaining(), capMs)));
  }
}

/** Race a promise against a timeout. The underlying work keeps running; use it for detached work. */
export async function withTimeout<T>(promise: Promise<T>, ms: number, system: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new UpstreamError(system, 'timeout', `${system} did not answer within ${ms} ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
