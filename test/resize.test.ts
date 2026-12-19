import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkspaceEvent } from '../src/lib/eventBus.js';
import { bearer, type Harness, startHarness } from './harness.js';

const RESIZE = '/api/v1/projects/P-24117/items/DRV-03/resize';
let h: Harness;
afterEach(async () => h?.close());

describe('re-size flow', () => {
  it('moves to a larger frame and updates variant, 3D model and BOM together', async () => {
    h = await startHarness();
    const token = await h.token('sales_engineer');
    const events: WorkspaceEvent[] = [];
    h.services.events.subscribe('P-24117', (event) => events.push(event));

    const res = await request(h.app).post(RESIZE).set(bearer(token)).send({ powerKw: 110, expectedRevision: 1 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      itemId: 'DRV-03',
      revision: 2,
      variantChanged: true,
      previous: { variantCode: 'CWX-D400-R7-090', modelRef: { modelId: 'cwx-d-r7' } },
      current: { variantCode: 'CWX-D400-R8-132', modelRef: { modelId: 'cwx-d-r8' }, sizingInput: { powerKw: 110 } },
      sizing: { recommendedVariant: 'CWX-D400-R8-132', frame: 'R8', loadPercent: 83 },
    });
    const codes = (lines: Array<{ variantCode: string }>) => lines.map((line) => line.variantCode).sort();
    expect(codes(res.body.bomChange.added)).toEqual(['CWX-D400-R8-132', 'CWX-EMC-R8']);
    expect(codes(res.body.bomChange.removed)).toEqual(['CWX-D400-R7-090', 'CWX-EMC-R7']);
    expect(res.body.priceDelta).toMatchObject({ status: 'ok', currency: 'EUR' });
    expect(res.body.priceDelta.amount).toBeGreaterThan(0);
    expect(events).toContainEqual(expect.objectContaining({ type: 'item.updated', itemId: 'DRV-03', variantCode: 'CWX-D400-R8-132' }));

    // The same identity (DRV-03) now resolves to the new variant everywhere, and the sizing
    // panel reads the cached result instead of calling the tool again.
    const callsAfterResize = h.controls.calls.sizing;
    const sidebar = await request(h.app).get('/api/v1/projects/P-24117/items/DRV-03/sidebar').set(bearer(token));
    expect(sidebar.body.item).toMatchObject({ variantCode: 'CWX-D400-R8-132', revision: 2 });
    expect(sidebar.body.sections.catalogue.data.code).toBe('CWX-D400-R8-132');
    expect(sidebar.body.sections.sizing).toMatchObject({ status: 'ok', data: { matchesPlacedVariant: true } });
    expect(h.controls.calls.sizing).toBe(callsAfterResize);

    const bom = await request(h.app).get('/api/v1/projects/P-24117/bom').set(bearer(token));
    expect(bom.body.lines.map((line: { variantCode: string }) => line.variantCode)).toContain('CWX-D400-R8-132');
    expect(bom.body.lines.map((line: { variantCode: string }) => line.variantCode)).not.toContain('CWX-D400-R7-090');
  });

  it('keeps the variant when the new load still fits the current frame', async () => {
    h = await startHarness();
    const res = await request(h.app).post(RESIZE).set(bearer(await h.token('sales_engineer'))).send({ powerKw: 85 });
    expect(res.status).toBe(200);
    expect(res.body.variantChanged).toBe(false);
    expect(res.body.current.variantCode).toBe('CWX-D400-R7-090');
    expect(res.body.bomChange).toEqual({ added: [], removed: [], changed: [] });
    expect(res.body.priceDelta.amount).toBe(0);
  });

  it('changes nothing when the sizing tool is down', async () => {
    h = await startHarness((_config, controls) => {
      controls.sizing.down = true;
    });
    const token = await h.token('sales_engineer');
    const res = await request(h.app).post(RESIZE).set(bearer(token)).send({ powerKw: 110 });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('sizing_unavailable');
    expect(h.services.projects.getItem('P-24117', 'DRV-03')).toMatchObject({ variantCode: 'CWX-D400-R7-090', revision: 1 });
  });

  it('retries through the sizing tool\'s ordinary failures', async () => {
    h = await startHarness((_config, controls) => {
      controls.sizing.failureRate = 0.2;
      // The mock draws twice per call: latency, then "does this call fail?".
      // First attempt fails (0.1 < 0.2), second succeeds (0.9).
      const draws = [0.5, 0.1, 0.5, 0.9];
      controls.random = () => draws.shift() ?? 0.9;
    });
    const res = await request(h.app).post(RESIZE).set(bearer(await h.token('sales_engineer'))).send({ powerKw: 110 });
    expect(res.status).toBe(200);
    expect(h.controls.calls.sizing).toBe(2);
  });

  it('rejects a re-size based on an outdated revision', async () => {
    h = await startHarness();
    const token = await h.token('sales_engineer');
    await request(h.app).post(RESIZE).set(bearer(token)).send({ powerKw: 110, expectedRevision: 1 });
    const res = await request(h.app).post(RESIZE).set(bearer(token)).send({ powerKw: 150, expectedRevision: 1 });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'revision_conflict', details: { currentRevision: 2 } });
  });

  it('serialises two concurrent re-sizes of the same item', async () => {
    h = await startHarness();
    const token = await h.token('sales_engineer');
    const [a, b] = await Promise.all([
      request(h.app).post(RESIZE).set(bearer(token)).send({ powerKw: 110 }),
      request(h.app).post(RESIZE).set(bearer(token)).send({ powerKw: 150 }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([a.body.revision, b.body.revision].sort()).toEqual([2, 3]);
    expect(h.services.projects.getItem('P-24117', 'DRV-03')?.revision).toBe(3);
  });

  it('gives a channel partner the BOM change without any price', async () => {
    h = await startHarness();
    const res = await request(h.app).post(RESIZE).set(bearer(await h.token('channel_partner'))).send({ powerKw: 110 });
    expect(res.status).toBe(200);
    expect(res.body.priceDelta).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toMatch(/unitPrice|lineTotal/);
  });

  it('refuses to re-size a cabinet and validates the request', async () => {
    h = await startHarness();
    const token = await h.token('sales_engineer');
    const cabinet = await request(h.app).post('/api/v1/projects/P-24117/items/CAB-01/resize').set(bearer(token)).send({ powerKw: 50 });
    expect(cabinet.status).toBe(422);
    const invalid = await request(h.app).post(RESIZE).set(bearer(token)).send({ powerKw: -5 });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe('invalid_request');
  });
});
