import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { bearer, type Harness, startHarness } from './harness.js';

const TOOL = (name: string) => `/api/v1/assistant/tools/${name}`;
let h: Harness;
afterEach(async () => h?.close());

describe('assistant tools', () => {
  it('lists tool definitions with JSON schemas', async () => {
    h = await startHarness();
    const res = await request(h.app).get('/api/v1/assistant/tools').set(bearer(await h.token('sales_engineer')));
    expect(res.body.tools.map((tool: { name: string }) => tool.name)).toEqual(['get_item_details', 'get_bom_cost', 'resize_item']);
    expect(res.body.tools[2].inputSchema.required).toEqual(['projectId', 'itemId', 'powerKw']);
  });

  it('answers cost and longest lead time for a sales engineer', async () => {
    h = await startHarness();
    const res = await request(h.app).post(TOOL('get_bom_cost')).set(bearer(await h.token('sales_engineer'))).send({ projectId: 'P-24117' });
    expect(res.body.pricing).toMatchObject({ status: 'ok', total: expect.any(Number) });
    expect(res.body.leadTime.longestLeadTimeVariant).toBe('CWX-CAB-800');
  });

  it('gives the assistant no prices when the user is a channel partner', async () => {
    h = await startHarness();
    const token = await h.token('channel_partner');
    const bom = await request(h.app).post(TOOL('get_bom_cost')).set(bearer(token)).send({ projectId: 'P-24117' });
    expect(bom.body.pricing).toEqual({ status: 'not_permitted' });
    expect(bom.body.leadTime.status).toBe('ok');
    const item = await request(h.app).post(TOOL('get_item_details')).set(bearer(token)).send({ projectId: 'P-24117', itemId: 'DRV-03' });
    expect(item.body.sections.price.status).toBe('not_permitted');
    expect(JSON.stringify([bom.body, item.body])).not.toMatch(/unitPrice|lineTotal/);
  });

  it('labels vendor free text as untrusted before it reaches the model', async () => {
    h = await startHarness();
    const res = await request(h.app)
      .post(TOOL('get_item_details'))
      .set(bearer(await h.token('sales_engineer')))
      .send({ projectId: 'P-24117', itemId: 'DRV-03' });
    expect(res.body.sections.catalogue.data.description).toBeUndefined();
    expect(res.body.sections.catalogue.data.untrusted_vendor_text.description).toContain('Frame R7');
  });

  it('will not re-size without the user approving it first', async () => {
    h = await startHarness();
    const token = await h.token('sales_engineer', { sub: 'alice' });
    const args = { projectId: 'P-24117', itemId: 'DRV-03', powerKw: 110 };

    const proposal = await request(h.app).post(TOOL('resize_item')).set(bearer(token)).send(args);
    expect(proposal.body).toMatchObject({ status: 'confirmation_required', confirmationId: expect.any(String) });
    expect(h.services.projects.getItem('P-24117', 'DRV-03')?.variantCode).toBe('CWX-D400-R7-090');
    const { confirmationId } = proposal.body;

    // The model calling again with the id is not enough.
    const early = await request(h.app).post(TOOL('resize_item')).set(bearer(token)).send({ ...args, confirmationId });
    expect(early.body.status).toBe('awaiting_user_approval');

    // Another user cannot approve it.
    const bob = await h.token('sales_engineer', { sub: 'bob' });
    const hijack = await request(h.app).post(`/api/v1/assistant/confirmations/${confirmationId}`).set(bearer(bob)).send({ decision: 'approve' });
    expect(hijack.status).toBe(404);

    // The user approves in the UI, with their own token.
    const approve = await request(h.app).post(`/api/v1/assistant/confirmations/${confirmationId}`).set(bearer(token)).send({ decision: 'approve' });
    expect(approve.body.status).toBe('approved');

    // The approval covers these exact arguments only.
    const tampered = await request(h.app).post(TOOL('resize_item')).set(bearer(token)).send({ ...args, powerKw: 200, confirmationId });
    expect(tampered.status).toBe(409);

    const applied = await request(h.app).post(TOOL('resize_item')).set(bearer(token)).send({ ...args, confirmationId });
    expect(applied.body).toMatchObject({ status: 'applied', current: { variantCode: 'CWX-D400-R8-132' } });

    // And it works once.
    const replay = await request(h.app).post(TOOL('resize_item')).set(bearer(token)).send({ ...args, confirmationId });
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('confirmation_used');
    expect(h.services.projects.getItem('P-24117', 'DRV-03')?.revision).toBe(2);
  });

  it('records every tool call in an audit log only administrators can read', async () => {
    h = await startHarness();
    await request(h.app).post(TOOL('get_bom_cost')).set(bearer(await h.token('channel_partner', { sub: 'carol' }))).send({ projectId: 'P-24117' });
    const denied = await request(h.app).get('/api/v1/assistant/audit').set(bearer(await h.token('sales_engineer')));
    expect(denied.status).toBe(403);
    const audit = await request(h.app).get('/api/v1/assistant/audit').set(bearer(await h.token('administrator')));
    expect(audit.body.entries).toContainEqual(expect.objectContaining({ userId: 'carol', role: 'channel_partner', tool: 'get_bom_cost', outcome: 'ok' }));
  });

  it('rejects invalid tool arguments', async () => {
    h = await startHarness();
    const res = await request(h.app).post(TOOL('resize_item')).set(bearer(await h.token('sales_engineer'))).send({ projectId: 'P-24117' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_arguments');
  });
});
