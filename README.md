# Sidebar integration service

Part B of the Cloudworx backend assessment: a small integration service (a backend-for-frontend)
that feeds the tool sidebar of the 3D workspace. It aggregates three mocked enterprise systems
(sizing tool, catalogue, pricing ERP), enforces price entitlements from a JWT, and keeps the
sidebar fast when those systems are slow, rate-limited or down.

The architecture write-up (Part A) is in [`docs/design.md`](docs/design.md), with the PDF
built from it in `docs/design.pdf`.

## Run it

Requires Node.js 20 or newer.

```bash
npm install
npm start          # mocks on :4000, service on :3000
npm test           # 52 tests, about 4 seconds
npm run demo       # in a second terminal: the three sequences from the brief
```

`npm start` runs the mocked systems and the mock OpenID Connect issuer on port 4000 and the
integration service on port 3000. Get a token and call the service:

```bash
TOKEN=$(npm run -s token -- sales_engineer DE)
curl -s localhost:3000/api/v1/projects/P-24117/items/DRV-03/sidebar -H "authorization: Bearer $TOKEN"
curl -s localhost:3000/api/v1/projects/P-24117/bom -H "authorization: Bearer $TOKEN"
curl -s -X POST localhost:3000/api/v1/projects/P-24117/items/DRV-03/resize \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"powerKw":110}'

# The same calls as a channel partner: no prices anywhere in the responses.
TOKEN=$(npm run -s token -- channel_partner FR)
```

Turn the mocks against you with environment variables:

| Variable | Effect |
| --- | --- |
| `MOCK_SIZING_DOWN=true` | every sizing call fails (watch the breaker open in `/readyz`) |
| `MOCK_SIZING_FAILURE_RATE=0.5` | sizing failure rate (default 0.2) |
| `MOCK_PRICING_DOWN=true` | ERP in its maintenance window |
| `SIDEBAR_BUDGET_MS`, `CATALOGUE_TTL_MS`, `SIZING_TTL_MS`, `PRICING_TTL_MS`, `PRICING_RPS` | budgets and cache lifetimes |
| `START_MOCKS=false` with `CATALOGUE_URL`, `SIZING_URL`, `PRICING_URL`, `OIDC_ISSUER`, `OIDC_JWKS_URL` | point at other systems |

Docker: `docker build -t sidebar . && docker run -p 3000:3000 -p 4000:4000 sidebar`.

## The mocked systems

| System | Behaviour | Where |
| --- | --- | --- |
| Sizing tool | 0.5 to 3 s per call, fails 20% of calls with 503, needs the user's bearer token, picks the smallest drive frame that covers the load | `src/mocks/mockSystems.ts` |
| Catalogue | static JSON: 10 drive variants (frames R5 to R9 at 400 V and 690 V), EMC filters, a control panel and 3 cabinets, each drive with a 3D model reference at three levels of detail | `src/mocks/data/catalogue.json` |
| Pricing (ERP) | 5 requests per second (429 with `Retry-After` beyond that), prices by country and customer group, lead times, 24-hour validity, batch lookup | `src/mocks/mockSystems.ts` |
| Identity provider | RS256 keys, discovery document, JWKS, and a dev-only token endpoint with `role`, `country` and `customer_group` claims | `src/mocks/mockIdp.ts` |

The seeded project is `P-24117` (water plant pump room) with cabinet `CAB-01` and drives
`DRV-03` (75 kW, frame R7) and `DRV-04` (45 kW, frame R6).

## API

All routes under `/api/v1` need `Authorization: Bearer <token>`.

| Route | What it does |
| --- | --- |
| `GET /projects/:projectId/items/:itemId/sidebar` | All panels for one placed item within a 1 s budget, with a status per section |
| `POST /projects/:projectId/items/:itemId/resize` | `{ powerKw, voltageV?, duty?, expectedRevision? }`. Sizes the drive; if the recommended variant changes, updates the variant and 3D model reference and returns the BOM change |
| `GET /projects/:projectId/bom` | Project bill of materials; prices and totals only for roles allowed to see them |
| `GET /projects/:projectId/events` | Server-sent events: `sizing.completed`, `sizing.failed`, `item.updated` |
| `GET /assistant/tools`, `POST /assistant/tools/:name` | Assistant tools `get_item_details`, `get_bom_cost`, `resize_item` |
| `POST /assistant/confirmations/:id` | `{ decision: "approve" \| "reject" }`, called by the UI when the user approves an assistant's proposed change |
| `GET /assistant/audit` | Assistant tool-call audit log (administrators only) |
| `GET /healthz`, `GET /readyz` | Liveness, and readiness with the sizing circuit state |

### The panel contract

Every sidebar panel comes back in the same envelope, so the frontend renders any panel,
including ones added later, with the same states:

```jsonc
{
  "status": "ok" | "stale" | "unavailable" | "not_permitted",
  "data": { ... },                 // only for ok and stale
  "meta": {
    "source": "sizing",
    "fetchedAt": "2026-12-19T11:42:05Z",
    "ageMs": 0,
    "reason": "circuit_open",      // why it is stale, unavailable or not permitted
    "pending": true,               // a newer result will arrive over /events
    "retryAfterMs": 12000          // when it is worth asking again
  }
}
```

Sidebar response for a sales engineer while the sizing tool is still working:

```jsonc
{
  "projectId": "P-24117",
  "item": { "itemId": "DRV-04", "kind": "drive", "variantCode": "CWX-D400-R6-055", "modelRef": { ... }, "revision": 1 },
  "sections": {
    "catalogue": { "status": "ok", "data": { ... } },
    "sizing":    { "status": "unavailable", "meta": { "reason": "slow_upstream", "pending": true } },
    "price":     { "status": "ok", "data": { "unitPrice": 5210, "currency": "EUR", ... } },
    "leadTime":  { "status": "ok", "data": { "leadTimeDays": 12 } }
  },
  "budgetMs": 1000,
  "elapsedMs": 948
}
```

## How the requirements are met

**Partial results within 1 s.** `SidebarService` runs every panel in parallel under one
`Deadline`. A panel that is not back in time is reported as `unavailable` instead of holding
up the rest, so the response always lands inside the budget. Sizing takes longer than the
whole budget, so the sizing panel never waits for a run: it serves the cached result for the
item's current motor data, starts a run in the background if there is none, returns
`pending: true`, and pushes the result over `/events` when it completes. The next selection
is then instant from cache.

**Cache TTL per system** (`src/config.ts`), each with a stale window used only when the
system fails:

| System | Fresh for | Served stale for | Why |
| --- | --- | --- | --- |
| Catalogue | 1 hour | 24 hours | changes nightly plus a daytime feed |
| Sizing | 24 hours | 7 days | a result is a function of its input; keyed by a hash of the input |
| Pricing | 15 minutes | 24 hours | quotes are valid 24 h, but list prices can move; keyed by country, customer group and variant |

All three caches are shared across users because none of the cached data is personal;
entitlements are applied after the cache, on the way out.

**Retries, backoff and the circuit breaker.** `retry()` uses exponential backoff with full
jitter and never sleeps past the caller's deadline; it honours `Retry-After`. The breaker on
the sizing tool (`CircuitBreaker`) trips on the *failure rate* over the last 20 calls (50%),
not on consecutive failures, because the tool fails 20% of the time on a good day. Retries
wrap the breaker, so each attempt counts and retries stop the moment it opens. While open,
the sizing panel answers `unavailable` (or `stale`) with `retryAfterMs` and makes no call.

**Rate limits.** A client-side token bucket keeps pricing at 4 requests per second (under the
ERP's 5) and sizing at 18 (under 20), with an interactive lane that jumps ahead of background
work. A caller that cannot get a slot before its deadline fails fast with `rate_limited`
instead of queueing. Cache misses for the same price or sizing input are de-duplicated while
in flight, and a whole BOM is one batched ERP request.

**Entitlements.** The JWT is verified against the issuer's JWKS (signature, `iss`, `aud`,
`exp`, RS256 only), and unknown roles are rejected rather than defaulted. Permissions are
field-level (`src/auth/entitlements.ts`): a channel partner gets lead times but never a price.
For them the price panel is `not_permitted` and the ERP is not even asked; in the BOM, price
fields are absent from the payload, not blanked.

**Re-size consistency.** The item's identity (`projectId`, `itemId`) never changes; its
variant does. A re-size holds a per-item lock, checks the optional `expectedRevision`, and
changes variant, 3D model reference and sizing input in one step, only after both the sizing
result and the catalogue data for the new variant are in hand. If either system fails,
nothing changes and the client gets a 503 that says so. The new sizing result is cached, so
the sidebar shows it immediately.

## Optional items

All five are done:

- **Assistant tools (MCP).** `get_item_details`, `get_bom_cost` and `resize_item` wrap the
  same services with the user's principal, so the assistant has no path to data the user
  cannot see. `resize_item` only proposes; the user approves through
  `POST /assistant/confirmations/:id` (a UI action with the user's own token), and the approval
  is bound to that user, the exact arguments and the item revision, expires after 5 minutes and
  works once. Vendor free text is passed to the model inside an `untrusted_vendor_text` field.
  Every call is audited. `npm run mcp` starts a stdio MCP server that forwards to these
  endpoints with `WORKSPACE_ACCESS_TOKEN`, so enforcement stays in one place.
- **Server push.** SSE at `/projects/:projectId/events`.
- **Adapter registry.** `PanelRegistry` in `src/app.ts`. A fourth system is one new provider
  file plus one `register(...)` line; the sidebar service and other panels do not change.
- **OIDC token checks** against the mock issuer's JWKS: signature, issuer, audience, expiry.
- **Dockerfile and CI** (`.github/workflows/ci.yml`): typecheck, tests, build, audit, image
  build and smoke test.

## Tests

`npm test` runs 52 tests with Vitest and Supertest against real HTTP mocks on an ephemeral
port. They cover:

- `sidebar.test.ts`: all ok; sizing down; sizing slower than the budget (pending, then
  pushed); stale fallback; ERP maintenance window; breaker open with no upstream call;
  single sizing run for concurrent selections; panels per item kind.
- `entitlements.test.ts`: prices for a sales engineer, none for a channel partner in BOM and
  sidebar, prices by token country; expired, wrong audience, wrong issuer, forged signature,
  `alg: none` and unknown role tokens.
- `resize.test.ts`: frame change updating variant, 3D model and BOM together; no-change
  re-size; sizing down leaves the item untouched; retry through ordinary failures; revision
  conflict; concurrent re-sizes; channel partner gets no price delta; validation.
- `pricing.test.ts`: a burst of 15 requests never trips the ERP's limit; cache hits; one
  request per BOM.
- `assistant.test.ts`: tool schemas; entitlement-filtered answers; untrusted text labelling;
  the confirmation flow (no early apply, no cross-user approval, no tampered arguments, single
  use); audit log.
- `events.test.ts`: a slow sizing result arrives over SSE.
- `resilience.test.ts`: breaker, retry, cache and limiter units.

## Simplified on purpose

- **One process, in-memory state.** Caches, rate limiters, the project store, confirmations
  and events are in memory, so this runs as one replica. Production uses Redis for shared
  caches, the distributed rate limiter and pub/sub, and MongoDB for the project working copy
  and audit log (see the design document).
- **Projects.** The host application owns projects. Here a seeded in-memory store stands in
  for it; production writes changes back through the host API and listens to its webhooks.
- **Catalogue on demand.** Production syncs the nightly export and change feed into its own
  read model; here the adapter reads the static JSON through HTTP.
- **Token forwarding.** The sizing mock receives the user's token as is; production exchanges
  it for an on-behalf-of token scoped to the sizing API.
- **SSE authentication** uses the `Authorization` header, which works with `fetch`-based SSE
  clients; a browser `EventSource` would use a short-lived ticket or cookie instead.

## Project layout

```
src/
  app.ts                  wiring, routes, panel registry
  config.ts               budgets, TTLs, retry and breaker settings per system
  auth/                   token verification, role permissions
  domain/                 types, project store
  integrations/           one client per system, panel providers, registry
  resilience/             deadline, retry, circuit breaker, token bucket, TTL cache
  services/               sidebar, BOM, re-size
  mcp/                    assistant tools and the stdio MCP server
  mocks/                  mocked systems, mock identity provider, catalogue data
test/                     Vitest suites
scripts/                  token and demo helpers
docs/                     design document (Part A)
```

## Use of AI tools

This submission was built with Claude (Anthropic) working as a coding agent. It read the
brief, proposed the architecture, wrote the design document, the service and the tests, and
ran the tests and the demo to check the behaviour. The prompts were task-level ("build the
sidebar service described in the brief, Node.js and TypeScript, with tests for partial results,
entitlements and the re-size flow"), followed by review and change requests on the results.
