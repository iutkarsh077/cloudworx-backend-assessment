import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { bearer, type Harness, startHarness } from './harness.js';

let h: Harness;
afterEach(async () => h?.close());

describe('pricing rate limit', () => {
  it('stays under the ERP limit during a burst, degrading instead of queueing past the budget', async () => {
    h = await startHarness();
    const countries = ['DE', 'FR', 'GB', 'US', 'IN'];
    const items = ['DRV-03', 'DRV-04', 'CAB-01'];
    // 15 distinct (country, variant) cache keys requested at the same moment.
    const tokens = await Promise.all(countries.map((country) => h.token('sales_engineer', { country, sub: country })));
    const started = Date.now();
    const responses = await Promise.all(
      tokens.flatMap((token) =>
        items.map((item) => request(h.app).get(`/api/v1/projects/P-24117/items/${item}/sidebar`).set(bearer(token))),
      ),
    );
    expect(Date.now() - started).toBeLessThan(h.config.sidebarBudgetMs + 300);
    expect(h.controls.calls.pricingRejected).toBe(0);

    const priceStatuses = responses.map((res) => res.body.sections.price.status);
    expect(priceStatuses.filter((status) => status === 'ok').length).toBeGreaterThan(0);
    // Whatever could not get an ERP slot in time is reported, not left spinning.
    for (const res of responses) {
      const price = res.body.sections.price;
      expect(['ok', 'unavailable']).toContain(price.status);
      if (price.status === 'unavailable') expect(price.meta.reason).toBe('rate_limited');
    }
    // Price and lead time for the same item share one ERP request.
    expect(h.controls.calls.pricing).toBeLessThanOrEqual(responses.length);
  });

  it('serves the second request for the same price from cache', async () => {
    h = await startHarness();
    const token = await h.token('sales_engineer');
    await request(h.app).get('/api/v1/projects/P-24117/items/DRV-03/sidebar').set(bearer(token));
    const before = h.controls.calls.pricing;
    await request(h.app).get('/api/v1/projects/P-24117/items/DRV-03/sidebar').set(bearer(token));
    expect(h.controls.calls.pricing).toBe(before);
  });

  it('fetches a whole BOM in one ERP request', async () => {
    h = await startHarness();
    await request(h.app).get('/api/v1/projects/P-24117/bom').set(bearer(await h.token('sales_engineer')));
    expect(h.controls.calls.pricing).toBe(1);
  });
});
