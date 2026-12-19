import { generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, type Harness, startHarness } from './harness.js';

const BOM = '/api/v1/projects/P-24117/bom';
let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => h.close());

describe('project BOM and price entitlements', () => {
  it('gives a sales engineer line prices, a total and the longest lead time', async () => {
    const res = await request(h.app).get(BOM).set(bearer(await h.token('sales_engineer', { country: 'DE' })));
    expect(res.status).toBe(200);
    expect(res.body.pricing).toMatchObject({ status: 'ok', currency: 'EUR', total: expect.any(Number) });
    expect(res.body.leadTime).toMatchObject({ status: 'ok', longestLeadTimeDays: 38, longestLeadTimeVariant: 'CWX-CAB-800' });
    const drive = res.body.lines.find((line: { variantCode: string }) => line.variantCode === 'CWX-D400-R7-090');
    expect(drive).toMatchObject({ quantity: 1, unitPrice: 7380, lineTotal: 7380, currency: 'EUR', itemIds: ['DRV-03'] });
    // Both drives share the assistant panel: one line, quantity 2.
    const panel = res.body.lines.find((line: { variantCode: string }) => line.variantCode === 'CWX-PANEL-ASSIST');
    expect(panel).toMatchObject({ quantity: 2, itemIds: ['DRV-03', 'DRV-04'] });
    const sum = res.body.lines.reduce((acc: number, line: { lineTotal: number }) => acc + line.lineTotal, 0);
    expect(res.body.pricing.total).toBeCloseTo(sum, 2);
  });

  it('never sends a price to a channel partner, but still shows lead times', async () => {
    const res = await request(h.app).get(BOM).set(bearer(await h.token('channel_partner')));
    expect(res.status).toBe(200);
    expect(res.body.pricing).toEqual({ status: 'not_permitted' });
    expect(res.body.leadTime.status).toBe('ok');
    // Not hidden: absent from the payload entirely.
    const raw = JSON.stringify(res.body);
    expect(raw).not.toMatch(/unitPrice|lineTotal|"total"|currency/);
    expect(res.body.lines.length).toBeGreaterThan(0);
  });

  it('marks the price panel not_permitted for a channel partner in the sidebar', async () => {
    const res = await request(h.app)
      .get('/api/v1/projects/P-24117/items/DRV-03/sidebar')
      .set(bearer(await h.token('channel_partner')));
    expect(res.body.sections.price).toEqual({ status: 'not_permitted', meta: { source: 'price', reason: 'missing_permission' } });
    expect(res.body.sections.leadTime.status).toBe('ok');
    expect(JSON.stringify(res.body)).not.toContain('unitPrice');
  });

  it('prices by the country in the token', async () => {
    const res = await request(h.app).get(BOM).set(bearer(await h.token('sales_engineer', { country: 'GB' })));
    expect(res.body.pricing.currency).toBe('GBP');
  });
});

describe('token validation', () => {
  const sidebar = '/api/v1/projects/P-24117/items/DRV-03/sidebar';

  it('rejects a request without a token', async () => {
    const res = await request(h.app).get(sidebar);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('missing_token');
  });

  it('rejects an expired token', async () => {
    const res = await request(h.app).get(sidebar).set(bearer(await h.token('sales_engineer', { expiresIn: -120 })));
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('token_expired');
  });

  it('rejects a token for another audience', async () => {
    const res = await request(h.app).get(sidebar).set(bearer(await h.token('sales_engineer', { audience: 'other-app' })));
    expect(res.status).toBe(401);
  });

  it('rejects a token from another issuer', async () => {
    const res = await request(h.app).get(sidebar).set(bearer(await h.token('sales_engineer', { issuer: 'https://evil.example' })));
    expect(res.status).toBe(401);
  });

  it('rejects a token signed with a key the issuer does not publish', async () => {
    const { privateKey } = await generateKeyPair('RS256');
    const forged = await new SignJWT({ role: 'administrator', country: 'DE' })
      .setProtectedHeader({ alg: 'RS256', kid: 'mock-key-1' })
      .setSubject('mallory')
      .setIssuer(h.config.auth.issuer)
      .setAudience(h.config.auth.audience)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
    const res = await request(h.app).get(sidebar).set(bearer(forged));
    expect(res.status).toBe(401);
  });

  it('rejects an unsigned (alg none) token', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ sub: 'x', role: 'administrator', country: 'DE', iss: h.config.auth.issuer, aud: h.config.auth.audience, exp: 9999999999, iat: 1 }),
    ).toString('base64url');
    const res = await request(h.app).get(sidebar).set(bearer(`${header}.${payload}.`));
    expect(res.status).toBe(401);
  });

  it('rejects a valid token with an unknown role instead of guessing', async () => {
    const res = await request(h.app).get(sidebar).set(bearer(await h.token('superuser' as never)));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('invalid_claims');
  });
});
