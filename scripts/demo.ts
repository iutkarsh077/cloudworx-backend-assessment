/**
 * Walks through the three sequences from the brief against a running service (npm start):
 *  1. select a drive, then select it again (cache), with per-section status;
 *  2. raise the motor load so the drive is re-sized to a larger frame;
 *  3. the assistant's "what will it cost / longest lead time" for both roles.
 */
const api = process.env.API_URL ?? 'http://localhost:3000/api/v1';
const idp = `${process.env.MOCK_BASE_URL ?? 'http://localhost:4000'}/idp/token`;

async function token(role: string) {
  const res = await fetch(idp, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, country: 'DE', sub: `${role}-demo` }) });
  return ((await res.json()) as { access_token: string }).access_token;
}
async function call(method: string, path: string, tok: string, body?: unknown) {
  const started = Date.now();
  const res = await fetch(`${api}${path}`, {
    method,
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, ms: Date.now() - started, body: (await res.json()) as any };
}
const summary = (sections: Record<string, { status: string; meta: { reason?: string; pending?: boolean } }>) =>
  Object.entries(sections)
    .map(([id, s]) => `${id}=${s.status}${s.meta.reason ? `(${s.meta.reason}${s.meta.pending ? ', pending' : ''})` : ''}`)
    .join('  ');

const engineer = await token('sales_engineer');
const partner = await token('channel_partner');

console.log('\n1) Engineer selects DRV-04 in 3D');
let r = await call('GET', '/projects/P-24117/items/DRV-04/sidebar', engineer);
console.log(`   ${r.ms} ms  ${summary(r.body.sections)}`);
await new Promise((resolve) => setTimeout(resolve, 3500));
r = await call('GET', '/projects/P-24117/items/DRV-04/sidebar', engineer);
console.log(`   again after the background sizing run: ${r.ms} ms  ${summary(r.body.sections)}`);

console.log('\n2) Engineer raises motor M3 on DRV-03 from 75 kW to 110 kW');
r = await call('POST', '/projects/P-24117/items/DRV-03/resize', engineer, { powerKw: 110 });
if (r.status === 200) {
  console.log(`   ${r.ms} ms  ${r.body.previous.variantCode} -> ${r.body.current.variantCode}, 3D model ${r.body.current.modelRef?.modelId}`);
  console.log(`   BOM added: ${r.body.bomChange.added.map((l: any) => l.variantCode).join(', ')}`);
  console.log(`   BOM removed: ${r.body.bomChange.removed.map((l: any) => l.variantCode).join(', ')}`);
  console.log(`   price change: ${r.body.priceDelta?.amount} ${r.body.priceDelta?.currency}`);
} else {
  console.log(`   ${r.status}: ${r.body.error?.message} (the sizing mock fails 20% of calls; run the demo again)`);
}

console.log('\n3) Assistant: "What will this layout cost, and which item has the longest lead time?"');
for (const [who, tok] of [['sales engineer', engineer], ['channel partner', partner]] as const) {
  r = await call('POST', '/assistant/tools/get_bom_cost', tok, { projectId: 'P-24117' });
  const cost = r.body.pricing.status === 'ok' || r.body.pricing.status === 'stale' ? `${r.body.pricing.total} ${r.body.pricing.currency}` : `price ${r.body.pricing.status}`;
  console.log(`   ${who}: cost ${cost}; longest lead time ${r.body.leadTime.longestLeadTimeDays} days (${r.body.leadTime.longestLeadTimeVariant})`);
}
console.log();
