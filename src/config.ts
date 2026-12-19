/**
 * All tunables in one place. Every external system gets an explicit cache TTL,
 * timeout and retry policy, so the trade-offs are visible and reviewable.
 */
export interface RetryPolicy {
  /** Total attempts including the first one. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export interface SystemConfig {
  baseUrl: string;
  /** How long a cached response counts as fresh. */
  ttlMs: number;
  /** How long a stale entry may still be served when the system fails. */
  staleTtlMs: number;
  /** Per-request timeout for interactive calls (also capped by the caller's deadline). */
  timeoutMs: number;
  retry: RetryPolicy;
}

export interface Config {
  port: number;
  mockPort: number;
  /** Time budget for the whole sidebar response. */
  sidebarBudgetMs: number;
  /** Time a user-initiated re-size may wait for the sizing tool. */
  resizeTimeoutMs: number;
  auth: {
    issuer: string;
    audience: string;
    jwksUrl: string;
  };
  catalogue: SystemConfig;
  sizing: SystemConfig & {
    breaker: { windowSize: number; minCalls: number; failureRateThreshold: number; openMs: number };
  };
  pricing: SystemConfig & {
    /** Client-side ceiling, kept under the vendor's limit of 5 rps. */
    requestsPerSecond: number;
    burst: number;
  };
}

const num = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`Environment variable ${name} must be a number`);
  return value;
};

const str = (name: string, fallback: string): string => process.env[name] || fallback;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export function loadConfig(overrides: Partial<{ port: number; mockPort: number }> = {}): Config {
  const mockPort = overrides.mockPort ?? num('MOCK_PORT', 4000);
  const mockBase = str('MOCK_BASE_URL', `http://localhost:${mockPort}`);
  return {
    port: overrides.port ?? num('PORT', 3000),
    mockPort,
    sidebarBudgetMs: num('SIDEBAR_BUDGET_MS', 1000),
    resizeTimeoutMs: num('RESIZE_TIMEOUT_MS', 10_000),
    auth: {
      issuer: str('OIDC_ISSUER', `${mockBase}/idp`),
      audience: str('OIDC_AUDIENCE', 'workspace-bff'),
      jwksUrl: str('OIDC_JWKS_URL', `${mockBase}/idp/.well-known/jwks.json`),
    },
    catalogue: {
      baseUrl: str('CATALOGUE_URL', `${mockBase}/catalogue`),
      // Catalogue data changes rarely (nightly export + change feed): long TTL.
      ttlMs: num('CATALOGUE_TTL_MS', 1 * HOUR),
      staleTtlMs: 24 * HOUR,
      timeoutMs: 400,
      retry: { maxAttempts: 2, baseDelayMs: 50, maxDelayMs: 200 },
    },
    sizing: {
      baseUrl: str('SIZING_URL', `${mockBase}/sizing`),
      // A sizing result is a pure function of (input, tool version): safe to keep for a day.
      ttlMs: num('SIZING_TTL_MS', 24 * HOUR),
      staleTtlMs: 7 * 24 * HOUR,
      timeoutMs: 3_500,
      retry: { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1_000 },
      breaker: { windowSize: 20, minCalls: 5, failureRateThreshold: 0.5, openMs: 15_000 },
    },
    pricing: {
      baseUrl: str('PRICING_URL', `${mockBase}/pricing`),
      // Quotes are valid for 24 h, but list prices can change: refresh every 15 min.
      ttlMs: num('PRICING_TTL_MS', 15 * MINUTE),
      staleTtlMs: 24 * HOUR,
      timeoutMs: 600,
      retry: { maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 500 },
      requestsPerSecond: num('PRICING_RPS', 4),
      burst: 4,
    },
  };
}
