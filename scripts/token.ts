/**
 * Print a token from the mock identity provider (the service must be running).
 *   npm run token -- sales_engineer DE
 *   npm run token -- channel_partner FR
 */
const [role = 'sales_engineer', country = 'DE', customerGroup = 'standard'] = process.argv.slice(2);
const base = process.env.MOCK_BASE_URL ?? `http://localhost:${process.env.MOCK_PORT ?? 4000}`;
const response = await fetch(`${base}/idp/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ role, country, customerGroup, sub: `${role}-demo` }),
});
if (!response.ok) {
  console.error(`Could not get a token (${response.status}). Is "npm start" running?`, await response.text());
  process.exit(1);
}
const { access_token } = (await response.json()) as { access_token: string };
console.log(access_token);
