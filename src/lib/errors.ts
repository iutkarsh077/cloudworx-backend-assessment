/** Errors that carry an HTTP status and a stable machine-readable code. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

/** Raised by adapters when an upstream system fails in a way the caller can degrade around. */
export class UpstreamError extends Error {
  constructor(
    readonly system: string,
    readonly code:
      | 'timeout'
      | 'http_error'
      | 'network_error'
      | 'circuit_open'
      | 'rate_limited'
      | 'bad_response'
      | 'not_found',
    message: string,
    readonly options: { status?: number; retryAfterMs?: number; retryable?: boolean } = {},
  ) {
    super(message);
    this.name = 'UpstreamError';
  }

  get retryable(): boolean {
    if (this.options.retryable !== undefined) return this.options.retryable;
    return this.code === 'timeout' || this.code === 'network_error' || this.code === 'http_error';
  }
}
