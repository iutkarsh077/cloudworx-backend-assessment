import { UpstreamError } from './errors.js';

export interface HttpRequest {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: unknown;
  signal: AbortSignal;
}

/**
 * fetch() wrapper that turns every failure into an UpstreamError with a code the
 * resilience layer understands (retryable or not, Retry-After honoured).
 */
export async function fetchJson<T>(system: string, url: string, request: HttpRequest): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: request.method ?? 'GET',
      headers: {
        accept: 'application/json',
        ...(request.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...request.headers,
      },
      body: request.body !== undefined ? JSON.stringify(request.body) : undefined,
      signal: request.signal,
    });
  } catch (error) {
    if (request.signal.aborted) {
      throw new UpstreamError(system, 'timeout', `${system} timed out`);
    }
    throw new UpstreamError(system, 'network_error', `${system} unreachable: ${(error as Error).message}`);
  }

  if (response.status === 429) {
    const header = Number(response.headers.get('retry-after'));
    throw new UpstreamError(system, 'rate_limited', `${system} rate limited the request`, {
      status: 429,
      retryAfterMs: Number.isFinite(header) && header > 0 ? header * 1000 : 1000,
      retryable: true,
    });
  }
  if (response.status === 404) {
    throw new UpstreamError(system, 'not_found', `${system} returned 404 for ${url}`, {
      status: 404,
      retryable: false,
    });
  }
  if (!response.ok) {
    // 5xx is worth retrying; other 4xx means our request is wrong and retrying will not help.
    throw new UpstreamError(system, 'http_error', `${system} returned HTTP ${response.status}`, {
      status: response.status,
      retryable: response.status >= 500,
    });
  }
  try {
    return (await response.json()) as T;
  } catch {
    throw new UpstreamError(system, 'bad_response', `${system} returned invalid JSON`, { retryable: false });
  }
}
