import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildServices, createApp, type Services } from '../src/app.js';
import { createTokenVerifier } from '../src/auth/verifyToken.js';
import { type Config, loadConfig } from '../src/config.js';
import type { Role } from '../src/domain/types.js';
import type { TokenRequest } from '../src/mocks/mockIdp.js';
import { createMockSystems, defaultControls, type MockControls } from '../src/mocks/mockSystems.js';
import type { Express } from 'express';

export interface Harness {
  app: Express;
  services: Services;
  controls: MockControls;
  config: Config;
  token(role: Role, extra?: Partial<TokenRequest>): Promise<string>;
  close(): Promise<void>;
}

/**
 * Real HTTP mocks on an ephemeral port + the integration service wired exactly as in
 * production, with fast and deterministic defaults (no random failures, ~20 ms latency).
 * Each test file gets fresh caches, breaker and project store.
 */
export async function startHarness(tweak: (config: Config, controls: MockControls) => void = () => {}): Promise<Harness> {
  const server: Server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const config = loadConfig();
  config.auth = { issuer: `${base}/idp`, audience: 'workspace-bff', jwksUrl: `${base}/idp/.well-known/jwks.json` };
  config.catalogue.baseUrl = `${base}/catalogue`;
  config.sizing.baseUrl = `${base}/sizing`;
  config.pricing.baseUrl = `${base}/pricing`;

  const controls = defaultControls();
  controls.sizing = { minLatencyMs: 20, maxLatencyMs: 40, failureRate: 0, down: false };
  controls.pricing.latencyMs = 5;
  controls.catalogue.latencyMs = 2;
  // Retry backoff is randomised; keep it small so failure tests stay fast.
  config.sizing.retry = { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 40 };
  config.pricing.retry = { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 40 };
  config.catalogue.retry = { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 40 };
  tweak(config, controls);

  const mocks = await createMockSystems(config.auth.issuer, config.auth.audience, controls);
  server.on('request', mocks.app);

  const services = buildServices(config);
  const app = createApp(services, createTokenVerifier(config.auth));
  return {
    app,
    services,
    controls,
    config,
    token: (role, extra = {}) => mocks.idp.issue({ role, country: 'DE', ...extra }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
