import express, { type Express } from 'express';
import { readFileSync } from 'node:fs';
import type { CatalogueVariant, Duty, SizingResult } from '../domain/types.js';
import { createMockIdp, type MockIdp } from './mockIdp.js';

const catalogue = JSON.parse(
  readFileSync(new URL('./data/catalogue.json', import.meta.url), 'utf8'),
) as { version: string; variants: CatalogueVariant[] };
const priceList = JSON.parse(
  readFileSync(new URL('./data/price-list.json', import.meta.url), 'utf8'),
) as Record<string, { listPriceEur: number; leadTimeDays: number }>;

/** Knobs the tests (and you, via env vars) can turn to simulate bad days. */
export interface MockControls {
  sizing: { minLatencyMs: number; maxLatencyMs: number; failureRate: number; down: boolean };
  pricing: { requestsPerSecond: number; down: boolean; latencyMs: number };
  catalogue: { down: boolean; latencyMs: number };
  random: () => number;
  /** Count of calls per system, so tests can assert caching and rate limiting. */
  calls: { sizing: number; pricing: number; catalogue: number; pricingRejected: number };
}

export function defaultControls(): MockControls {
  return {
    sizing: { minLatencyMs: 500, maxLatencyMs: 3000, failureRate: 0.2, down: false },
    pricing: { requestsPerSecond: 5, down: false, latencyMs: 30 },
    catalogue: { down: false, latencyMs: 10 },
    random: Math.random,
    calls: { sizing: 0, pricing: 0, catalogue: 0, pricingRejected: 0 },
  };
}

const COUNTRIES: Record<string, { currency: string; rate: number }> = {
  DE: { currency: 'EUR', rate: 1 },
  FR: { currency: 'EUR', rate: 1.03 },
  GB: { currency: 'GBP', rate: 0.86 },
  US: { currency: 'USD', rate: 1.08 },
  IN: { currency: 'INR', rate: 88 },
};
const CUSTOMER_GROUPS: Record<string, number> = { standard: 1, key_account: 0.92, oem: 0.88 };
const SIZING_TOOL_VERSION = 'sizing-api/2.4.1';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One Express app that hosts all three mocked enterprise systems plus the mock identity
 * provider, each under its own path prefix. The BFF only knows their base URLs, so moving
 * any of them to a separate host is a config change.
 */
export async function createMockSystems(
  issuerUrl: string,
  audience: string,
  controls: MockControls = defaultControls(),
): Promise<{ app: Express; idp: MockIdp; controls: MockControls }> {
  const app = express();
  app.use(express.json());
  const idp = await createMockIdp(issuerUrl, audience);
  app.use('/idp', idp.router);

  // ---- Catalogue: static JSON, read-only ----------------------------------------------
  const byCode = new Map(catalogue.variants.map((variant) => [variant.code, variant]));
  app.use('/catalogue', async (_req, res, next) => {
    controls.calls.catalogue++;
    if (controls.catalogue.down) {
      res.status(503).json({ error: 'catalogue unavailable' });
      return;
    }
    await delay(controls.catalogue.latencyMs);
    next();
  });
  app.get('/catalogue/v1/variants/:code', (req, res) => {
    const variant = byCode.get(req.params.code);
    if (!variant) {
      res.status(404).json({ error: 'unknown variant' });
      return;
    }
    res.json({ catalogueVersion: catalogue.version, variant });
  });
  app.get('/catalogue/v1/export', (_req, res) => {
    res.json(catalogue);
  });

  // ---- Sizing tool: slow, flaky, needs the user's delegated token ---------------------
  app.post('/sizing/v1/size', async (req, res) => {
    controls.calls.sizing++;
    if (!req.headers.authorization?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'delegated user token required' });
      return;
    }
    const { minLatencyMs, maxLatencyMs, failureRate, down } = controls.sizing;
    await delay(minLatencyMs + controls.random() * (maxLatencyMs - minLatencyMs));
    if (down || controls.random() < failureRate) {
      res.status(503).json({ error: 'sizing engine busy' });
      return;
    }
    const { powerKw, voltageV, duty } = req.body as { powerKw?: number; voltageV?: number; duty?: Duty };
    if (typeof powerKw !== 'number' || typeof voltageV !== 'number' || powerKw <= 0) {
      res.status(400).json({ error: 'powerKw and voltageV are required numbers' });
      return;
    }
    const required = powerKw * (duty === 'heavy' ? 1.25 : 1);
    const candidates = catalogue.variants
      .filter((v) => v.kind === 'drive' && v.voltageV === voltageV && (v.ratedPowerKw ?? 0) >= required)
      .sort((a, b) => (a.ratedPowerKw ?? 0) - (b.ratedPowerKw ?? 0));
    const best = candidates[0];
    if (!best) {
      res.status(422).json({ error: 'no drive in the range covers this load' });
      return;
    }
    const result: SizingResult = {
      recommendedVariant: best.code,
      frame: best.frame ?? '',
      loadPercent: Math.round((required / (best.ratedPowerKw ?? 1)) * 100),
      toolVersion: SIZING_TOOL_VERSION,
      calculatedAt: new Date().toISOString(),
    };
    res.json(result);
  });

  // ---- Pricing (ERP): rate limited, prices by country and customer group --------------
  let tokens = controls.pricing.requestsPerSecond;
  let lastRefill = Date.now();
  app.get('/pricing/v1/prices', async (req, res) => {
    controls.calls.pricing++;
    const now = Date.now();
    const rps = controls.pricing.requestsPerSecond;
    tokens = Math.min(rps, tokens + ((now - lastRefill) / 1000) * rps);
    lastRefill = now;
    if (tokens < 1) {
      const retryAfterMs = Math.ceil(((1 - tokens) / rps) * 1000);
      controls.calls.pricingRejected++;
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
      res.status(429).json({ error: 'rate limit exceeded', retryAfterMs });
      return;
    }
    tokens -= 1;
    if (controls.pricing.down) {
      res.status(503).json({ error: 'ERP maintenance window' });
      return;
    }
    await delay(controls.pricing.latencyMs);
    const country = String(req.query.country ?? '').toUpperCase();
    const group = String(req.query.customerGroup ?? 'standard');
    const codes = String(req.query.variants ?? '')
      .split(',')
      .map((code) => code.trim())
      .filter(Boolean);
    const market = COUNTRIES[country];
    if (!market) {
      res.status(404).json({ error: `no price list for country ${country}` });
      return;
    }
    if (codes.length === 0 || codes.length > 50) {
      res.status(400).json({ error: 'between 1 and 50 variant codes required' });
      return;
    }
    const factor = market.rate * (CUSTOMER_GROUPS[group] ?? 1);
    const validUntil = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    const prices = codes.flatMap((code) => {
      const entry = priceList[code];
      if (!entry) return [];
      return [
        {
          variantCode: code,
          currency: market.currency,
          unitPrice: Math.round(entry.listPriceEur * factor * 100) / 100,
          leadTimeDays: entry.leadTimeDays + (country === 'IN' || country === 'US' ? 14 : 0),
          validUntil,
        },
      ];
    });
    res.json({ country, customerGroup: group, prices });
  });

  return { app, idp, controls };
}
