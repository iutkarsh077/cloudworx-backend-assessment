import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkspaceEvent } from '../src/lib/eventBus.js';
import { bearer, type Harness, startHarness } from './harness.js';

const SIDEBAR = '/api/v1/projects/P-24117/items/DRV-03/sidebar';
let h: Harness;
afterEach(async () => h?.close());

const statuses = (body: { sections: Record<string, { status: string }> }) =>
  Object.fromEntries(Object.entries(body.sections).map(([id, section]) => [id, section.status]));

describe('sidebar aggregation', () => {
  it('returns every section as ok when all systems are healthy', async () => {
    h = await startHarness();
    const res = await request(h.app).get(SIDEBAR).set(bearer(await h.token('sales_engineer')));
    expect(res.status).toBe(200);
    expect(statuses(res.body)).toEqual({ catalogue: 'ok', sizing: 'ok', price: 'ok', leadTime: 'ok' });
    expect(res.body.sections.price.data).toMatchObject({ currency: 'EUR', unitPrice: expect.any(Number) });
    expect(res.body.item).toMatchObject({ itemId: 'DRV-03', variantCode: 'CWX-D400-R7-090' });
  });

  it('serves partial results when the sizing tool fails, and stays inside the budget', async () => {
    h = await startHarness((_config, controls) => {
      controls.sizing.down = true;
    });
    const started = Date.now();
    const res = await request(h.app).get(SIDEBAR).set(bearer(await h.token('sales_engineer')));
    expect(Date.now() - started).toBeLessThan(h.config.sidebarBudgetMs + 150);
    expect(statuses(res.body)).toEqual({ catalogue: 'ok', sizing: 'unavailable', price: 'ok', leadTime: 'ok' });
    expect(res.body.sections.sizing.meta.reason).toBe('http_error');
    expect(res.body.sections.sizing.data).toBeUndefined();
  });

  it('does not wait for a slow sizing run: marks it pending and pushes the result later', async () => {
    h = await startHarness((_config, controls) => {
      controls.sizing.minLatencyMs = 1_500;
      controls.sizing.maxLatencyMs = 1_500;
    });
    const events: WorkspaceEvent[] = [];
    h.services.events.subscribe('P-24117', (event) => events.push(event));

    const started = Date.now();
    const res = await request(h.app).get(SIDEBAR).set(bearer(await h.token('sales_engineer')));
    expect(Date.now() - started).toBeLessThan(h.config.sidebarBudgetMs + 150);
    expect(res.body.sections.sizing).toMatchObject({ status: 'unavailable', meta: { pending: true, reason: 'slow_upstream' } });
    expect(res.body.sections.catalogue.status).toBe('ok');

    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'sizing.completed', itemId: 'DRV-03', result: expect.objectContaining({ frame: 'R7' }) }),
    );
    // The completed run filled the cache: the next selection is instant and complete.
    const again = await request(h.app).get(SIDEBAR).set(bearer(await h.token('sales_engineer')));
    expect(again.body.sections.sizing.status).toBe('ok');
  });

  it('falls back to stale data when a system fails after a successful read', async () => {
    h = await startHarness((config) => {
      config.catalogue.ttlMs = 1; // expire almost immediately, keep the stale window
    });
    const token = await h.token('sales_engineer');
    await request(h.app).get(SIDEBAR).set(bearer(token));
    h.controls.catalogue.down = true;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const res = await request(h.app).get(SIDEBAR).set(bearer(token));
    expect(res.body.sections.catalogue.status).toBe('stale');
    expect(res.body.sections.catalogue.data.code).toBe('CWX-D400-R7-090');
  });

  it('marks price and lead time unavailable during the ERP maintenance window', async () => {
    h = await startHarness((_config, controls) => {
      controls.pricing.down = true;
    });
    const res = await request(h.app).get(SIDEBAR).set(bearer(await h.token('sales_engineer')));
    expect(statuses(res.body)).toEqual({ catalogue: 'ok', sizing: 'ok', price: 'unavailable', leadTime: 'unavailable' });
  });

  it('short-circuits the sizing tool once the breaker is open', async () => {
    h = await startHarness((config, controls) => {
      controls.sizing.down = true;
      config.sizing.breaker = { windowSize: 10, minCalls: 3, failureRateThreshold: 0.5, openMs: 60_000 };
    });
    const token = await h.token('sales_engineer');
    // One sidebar call makes up to 3 attempts, which is enough to trip the breaker.
    await request(h.app).get(SIDEBAR).set(bearer(token));
    expect(h.services.sizing.breaker.getState()).toBe('open');
    const callsBefore = h.controls.calls.sizing;

    const res = await request(h.app).get('/api/v1/projects/P-24117/items/DRV-04/sidebar').set(bearer(token));
    expect(res.body.sections.sizing).toMatchObject({ status: 'unavailable', meta: { reason: 'circuit_open' } });
    expect(res.body.sections.sizing.meta.retryAfterMs).toBeGreaterThan(0);
    expect(h.controls.calls.sizing).toBe(callsBefore);
  });

  it('runs the sizing tool once when several users select the same drive at once', async () => {
    h = await startHarness((_config, controls) => {
      controls.sizing.minLatencyMs = 200;
      controls.sizing.maxLatencyMs = 200;
    });
    const tokens = await Promise.all([h.token('sales_engineer', { sub: 'a' }), h.token('sales_engineer', { sub: 'b' })]);
    await Promise.all(tokens.map((token) => request(h.app).get(SIDEBAR).set(bearer(token))));
    expect(h.controls.calls.sizing).toBe(1);
  });

  it('only shows the panels that apply to the item', async () => {
    h = await startHarness();
    const res = await request(h.app)
      .get('/api/v1/projects/P-24117/items/CAB-01/sidebar')
      .set(bearer(await h.token('sales_engineer')));
    expect(Object.keys(res.body.sections).sort()).toEqual(['catalogue', 'leadTime', 'price']);
  });

  it('returns 404 for an unknown item', async () => {
    h = await startHarness();
    const res = await request(h.app)
      .get('/api/v1/projects/P-24117/items/NOPE/sidebar')
      .set(bearer(await h.token('sales_engineer')));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('item_not_found');
  });
});
