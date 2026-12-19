import { buildServices, createApp } from './app.js';
import { createTokenVerifier } from './auth/verifyToken.js';
import { loadConfig } from './config.js';
import { logger } from './lib/logger.js';
import { createMockSystems, defaultControls } from './mocks/mockSystems.js';

/**
 * Starts the mocked enterprise systems (and mock identity provider) on MOCK_PORT and the
 * integration service on PORT. Set START_MOCKS=false to point at real systems instead.
 */
async function main() {
  const config = loadConfig();

  if (process.env.START_MOCKS !== 'false') {
    const controls = defaultControls();
    controls.sizing.failureRate = Number(process.env.MOCK_SIZING_FAILURE_RATE ?? controls.sizing.failureRate);
    controls.sizing.down = process.env.MOCK_SIZING_DOWN === 'true';
    controls.pricing.down = process.env.MOCK_PRICING_DOWN === 'true';
    const mocks = await createMockSystems(config.auth.issuer, config.auth.audience, controls);
    await new Promise<void>((resolve) => mocks.app.listen(config.mockPort, () => resolve()));
    logger.info('mock systems listening', { port: config.mockPort, issuer: config.auth.issuer });
  }

  const services = buildServices(config);
  const verifier = createTokenVerifier(config.auth);
  const app = createApp(services, verifier);
  const server = app.listen(config.port, () => logger.info('integration service listening', { port: config.port }));

  const shutdown = () => {
    logger.info('shutting down');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5_000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((error) => {
  logger.error('failed to start', { error: (error as Error).message });
  process.exit(1);
});
