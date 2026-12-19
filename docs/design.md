---
title: "Workspace integration layer: architecture design"
subtitle: "Cloudworx backend assessment, Part A · Utkarsh Singh · December 2026"
---

# Summary

The workspace needs one backend that turns five systems it cannot change into a fast, coherent
sidebar, without ever showing a user something they may not see. My design is a single
**backend-for-frontend (BFF)** in Node.js and TypeScript, built as a modular monolith with **one
adapter per enterprise system** behind a common **panel contract**. Around it sit Redis (shared
cache, distributed rate limits, pub/sub), MongoDB (project working copy, catalogue read model,
outbox, audit), a sync worker for the catalogue and host webhooks, and an assistant orchestrator
that reaches data only through the same adapters, as the user.

The decisions that matter most:

1. **Never put a slow system on the critical path.** The sidebar answers within 1 s by fanning out
   under one deadline and returning a status per panel (`ok`, `stale`, `unavailable`,
   `not_permitted`). Sizing (1 to 6 s) is always served from cache or pushed later over
   server-sent events.
2. **Cache shared, filter late.** Catalogue, sizing results and prices are not personal, so they are
   cached once for everyone (prices per country and customer group). Entitlements are applied
   after the cache, on the way out, so caching never leaks and never fragments per user.
3. **Spend the 5 and 20 requests per second deliberately.** A distributed token bucket with an
   interactive lane, batching, single-flight de-duplication and cache warming keep us inside the
   vendors' limits at 600 concurrent sessions, and the design says what must change at 50,000.
4. **The identity of a placed item never changes; its variant does.** Scene node, sizing result,
   BOM line, price and documents all hang off `(projectId, itemId)`. The BOM is derived, never
   stored, so it cannot drift from the layout.
5. **The assistant has no privileges of its own.** Its tools call the same services with the
   user's token, writes are proposed by the model and approved by the user out of band, and
   untrusted text cannot raise what an injected instruction could achieve above what the user can
   already do.

Part B implements the core of this (sidebar, re-size, BOM, entitlements, caching, retries,
breaker, rate limiting) plus all optional items: MCP tools with confirmed writes, SSE, the adapter
registry, OIDC token checks, a Dockerfile and CI.

::: {.landscape}
# A1. Architecture diagram

![Components, protocols and trust boundaries](architecture.svg)

The diagram source is `docs/architecture.svg` in the repository: plain SVG, editable in any text
editor, Inkscape or draw.io.

**Trust boundaries.** The browser is untrusted: it holds only an access token whose audience is the
BFF, and everything it receives has already been filtered. The Azure tenant is the customer's
private network behind their WAF; components inside talk over private endpoints with managed
identities. The enterprise systems are a separate trust zone owned by other teams: the BFF is the
only component that calls them, and every call carries either an on-behalf-of user token or a
service credential, never the browser's raw token.
:::

# 1. Integration architecture

## One BFF with an adapter per system

I chose **one backend-for-frontend, structured as a modular monolith**: each enterprise system
has its own adapter module (client, cache policy, rate limiter, breaker, response validation), and
each sidebar panel is a provider registered in a panel registry. All of it ships as one deployable
that scales horizontally.

| Option | Verdict |
| --- | --- |
| One BFF, adapter modules inside (chosen) | One place for auth, entitlements, deadlines and the panel contract. Fan-out happens in-process, so a sidebar request costs one network hop to us, not one per panel. One team, one pipeline, one thing to pen-test. |
| API gateway in front of one microservice per system | Clean ownership if each adapter had its own team, but here it adds a hop per panel to a 1 s budget, five deployables, and entitlement logic copied five times or pushed into the gateway where it is hard to test. |
| GraphQL federation | Attractive for the frontend, but per-field authorisation and per-field partial failure are harder to reason about than four explicit panel statuses, and it adds a query planner nobody on the team needs yet. |
| Frontend calls each system directly | Impossible to enforce price rules, rate limits or caching, and it puts vendor tokens in the browser. |

The module boundaries are drawn so an adapter can be lifted into its own service later (for
example if the ERP adapter needs a single owner of the rate limit), without changing its interface.

## The panel contract

Every panel returns the same envelope. The frontend has one component that renders all four states,
so a new panel needs no new loading or error logic:

```json
{
  "status": "ok | stale | unavailable | not_permitted",
  "data": { "...": "only present for ok and stale" },
  "meta": {
    "source": "sizing",
    "fetchedAt": "2026-12-19T14:02:11Z",
    "ageMs": 5400,
    "reason": "circuit_open | rate_limited | timeout | ...",
    "pending": true,
    "retryAfterMs": 12000
  }
}
```

The sidebar response is `{ item, sections: { [panelId]: Section }, budgetMs, elapsedMs }`, where
`item` carries the identity, current variant, 3D model reference and revision. `pending: true`
promises an update over the event stream; `retryAfterMs` tells the panel when retrying is useful.

## Adding a sixth tool

A harmonics calculator joins the sidebar like this:

1. Write `harmonicsClient.ts`: base URL, auth mode (on-behalf-of or service), timeout, retry policy,
   TTL, rate limit and response schema, all in config.
2. Write `harmonicsPanel.ts` implementing `PanelProvider`: `id`, `requires` (a permission),
   `appliesTo(item)` (for example drives only) and `load(context)` returning a `Section`.
3. Register it: one line in the registry. If its result depends on other panels (harmonics needs
   the drive variant and cable data), the provider reads them from the shared item context or the
   cache, not from another panel's response.
4. Optionally expose it as an assistant tool by wrapping the same provider.

Nothing in the sidebar service, the other adapters or the frontend changes. Part B has this
registry; adding a fourth system is one new file plus one `register` line.

# 2. Identity and entitlements

## Token flow

The browser signs in with the customer's identity provider (authorisation code with PKCE) and
calls the BFF with an access token whose audience is the BFF. The BFF validates it on every
request: signature against the issuer's JWKS, issuer, audience, expiry with 30 s of clock skew, an
allow-list of algorithms, and required claims (`sub`, `role`, `country`). An unknown role is
rejected, never defaulted. Onward, each system gets the credential that fits how it decides access:

| Hop | Credential | Why |
| --- | --- | --- |
| Browser to BFF | User access token, audience = BFF | Standard resource-server validation; never forwarded as is. |
| BFF to sizing tool | **On-behalf-of token** (OAuth 2.0 token exchange, RFC 8693, or Entra ID OBO), audience = sizing API | The brief says sizing is called with the user's delegated token, so the vendor's licensing and audit see the real user. Exchanged tokens are cached per user until shortly before expiry. |
| BFF to document library | **On-behalf-of token** | Per-document permissions live in the library. Letting the library evaluate them for the actual user is the only way to be correct for 80,000 files whose ACLs change without telling us. |
| BFF to host projects API | **On-behalf-of token** | Project membership is the host's decision. Webhooks back from the host are verified by HMAC signature and timestamp. |
| BFF to pricing (ERP) | **Service account** (client credentials, certificate in Key Vault) | The ERP prices by country and customer group, not by end user, and the 5 rps limit belongs to our whole service. The BFF passes the user's country and customer group from verified claims and decides itself what the user may see. I assume the ERP has no per-user price permissions; if it does, this becomes an on-behalf-of call and the decision moves to the ERP. |
| BFF to catalogue | Service account, via our read model | Catalogue data is not user-specific. Only the sync worker calls the vendor. |
| BFF to Redis, MongoDB, Key Vault, LLM | Managed identity | No secrets in configuration. |

## Enforcing price visibility and document permissions on the server

Hiding a price in the UI is not a control: anything sent to the browser, or to the model, is
visible. Entitlements are therefore field-level permissions checked in the BFF **before
serialisation**:

| Permission | Sales engineer | Channel partner | Administrator |
| --- | --- | --- | --- |
| `price:read` | yes | **no** | yes |
| `leadtime:read` | yes | yes | yes |
| `sizing:run`, `layout:write` | yes | yes | yes |

- The **price panel** for a channel partner returns `not_permitted` and the ERP is not asked at all.
- In the **BOM**, price fields are absent from the payload for roles without `price:read`, not set
  to null. The same holds for re-size responses (no price delta), SSE events (which never carry
  prices) and assistant tool results.
- Country-specific prices come from the `country` claim in the verified token, never from a query
  parameter the client controls.
- The price **cache key** is `(country, customerGroup, variant)`, never the user. Entitlement is
  applied after the cache read, so one cached price serves every entitled engineer in that market
  and no unentitled user can reach it.
- "Some roles must never see prices" is read as a role list in configuration, extensible without code.
- **Documents:** the list for a variant is fetched from the library with the user's on-behalf-of
  token and cached **per user** for 60 seconds only (permissions can be revoked). Download links are
  short-lived signed URLs minted per request for that user, never cached or shared, and the browser
  downloads straight from the library. Public documents (most datasheets) are cached shared, keyed
  by document version, after the library confirms they are public.

Assumption: role and country arrive as token claims. If the identity provider only gives group IDs,
the BFF maps groups to roles in one table.

# 3. Linking the 3D scene to enterprise data

## One identity, many attributes

The stable key of a placed item is `(projectId, itemId)`. `itemId` is the scene node ID the frontend
created when the item was placed (a UUID; the brief's `DRV-03` is its label). Everything else is an
attribute or is derived:

| Concept | Where it lives | Link from the item |
| --- | --- | --- |
| Placed item | Host project layout; working copy in MongoDB | `itemId`, `revision`, position, label |
| Catalogue variant | Catalogue read model | `item.variantCode` |
| 3D model | Blob storage and CDN | `variant.model3d` (model ID with three levels of detail), copied to `item.modelRef` when the variant is set |
| Sizing result | Sizing tool owns it; we cache by input | `item.sizingInput` (motor power, voltage, duty), hashed to a cache key together with the sizing API version |
| BOM line | Derived on read, never stored | item's variant and the variant's `bomComponents`, aggregated by code |
| Price and lead time | ERP; cached per market | `(variantCode, country, customerGroup)` |
| Documents | Document library | `variantCode` and `productModel` |

Storing the BOM would create a second copy of the truth that can disagree with the layout. Deriving
it from items and catalogue on every read is cheap (a few hundred lines at most) and cannot drift.
A **quote** is different: when the engineer creates one, the BOM and prices are snapshotted with the
ERP's 24-hour validity, because a quote must not change under the customer.

## What happens on a re-size

1. The BFF takes a per-item lock (Redis lock with a short TTL in production) and checks the
   `expectedRevision` the client sent. A mismatch returns 409 with the current revision.
2. It calls the sizing tool with the new motor data.
3. If the recommended variant differs, it reads the new variant from the catalogue read model to get
   its 3D model reference and BOM components.
4. Only when both succeed does it write the item, in one document update guarded by revision:
   `variantCode`, `modelRef`, `sizingInput` and `revision + 1`, plus an **outbox** record in the same
   transaction. If either call fails, nothing changes and the user sees why.
5. The outbox worker writes the change to the host projects API. If the host rejects it (the project
   was locked or changed there), the item is rolled back and an `item.updated` event corrects every
   open view.
6. The response carries the old and new variant, the new model reference, the BOM delta and, for
   entitled roles, the price delta. An `item.updated` event reaches other open sessions.

Layout, BOM and price stay consistent because the variant, the model reference and the sizing input
move in one write, and BOM and price are derived from that write. The frontend swaps the 3D model
from the returned `modelRef`, keeping the item's position and connections, since those belong to the
identity, not the variant. A change made elsewhere in the host arrives as a webhook, bumps the
revision and invalidates the working copy, so a stale client gets 409 instead of overwriting it.

# 4. Latency and the sidebar

## Fan-out on selection

On a click the frontend calls one endpoint. The BFF loads the item (working copy, a few
milliseconds), creates one deadline of 925 ms, and starts every applicable panel in parallel. Each
adapter honours the deadline in its timeouts and retries, and a hard stop at the deadline turns
anything late into `unavailable`, so the response always lands within the budget. Typical cost is
one Redis round trip per panel, because the caches below are warm.

To make warm caches the normal case, opening a project triggers a **background warm-up** for every
item in the layout at low priority: catalogue (local anyway), sizing results by input hash, prices
for the user's market (one batched call), and the document list. The first click is then a cache hit.

## What is cached, where and for how long

| System | Cached data | Shared or per user | Fresh for | Served stale for | Invalidation |
| --- | --- | --- | --- | --- | --- |
| Catalogue | Read model in MongoDB; hot variants in Redis | Shared | until the change feed says otherwise (1 h TTL as a safety net) | 24 h | change feed events, nightly swap |
| Sizing | Result per input hash and API version | Shared | 24 h | 7 days | new sizing API version |
| Pricing | Price and lead time per (country, customer group, variant) | Shared within a market, filtered per user on read | 15 min | 24 h, marked stale | quote created; TTL |
| Documents | Document list per variant | Per user (60 s); public documents shared | 60 s | 10 min | none needed; short TTL |
| Host project | Working copy of the layout | Per project | until a webhook | n/a | host webhooks |
| On-behalf-of tokens | Exchanged token per user and audience | Per user | until 60 s before expiry | never | expiry |

Assumption: a sizing run is a pure function of its input and the tool's version, so results can be
shared between users. If the vendor ever makes results user-specific (for example private motor
libraries), the key gains the user or tenant.

## Partial responses and per-panel states

Each panel renders its own state: content with a "last updated 3 min ago" badge for `stale`, a short
reason and a retry for `unavailable`, nothing at all for `not_permitted`, and a skeleton only for
`pending`. A panel with partial data is better than a spinner on every panel, which is what the brief
asks for.

## Slow sizing runs and price changes

A sizing run is never awaited by the sidebar. On a cache miss the panel starts the run in the
background (single-flight per input, so ten users clicking the same drive cost one run), waits only
for what is left of the budget, and returns `pending`. When the run completes, its result is cached
and published on the project's channel; the browser's **server-sent events** stream delivers
`sizing.completed` and the panel updates. SSE is enough because traffic is server-to-client only, it
passes the WAF as ordinary HTTPS, and it reconnects with `Last-Event-ID`. Across replicas, events go
through Redis pub/sub so the replica holding the SSE connection receives what another replica
computed.

Prices do not change by push (the ERP has no feed), so they refresh on a 15-minute TTL, are
revalidated whenever the BOM or a quote is opened, and are snapshotted into a quote with the ERP's
24-hour validity. If a refresh finds a changed price, a `price.changed` event tells open BOM views to
reload.

# 5. Limits, outages and versions

## Staying within 20 and 5 requests per second

Rough numbers for 600 concurrent sessions: an active engineer selects an item every 10 to 20
seconds, so about 30 to 60 selections per second at peak, each wanting a sizing result and a price.
Without caching that is 2 to 3 times the sizing limit and 6 to 12 times the ERP limit, so caching is
not an optimisation here, it is the design.

| Measure | Sizing (20 rps) | Pricing (5 rps) |
| --- | --- | --- |
| Shared cache | by input hash; most selections are of items already sized in the layout | by market and variant; a market's working set is a few hundred variants |
| Single-flight | concurrent misses for the same input share one call | concurrent misses for the same price share one call |
| Batching | n/a (one run per input) | up to 50 variants per call: a whole BOM is one request |
| Client-side limit | 18 rps, distributed token bucket in Redis | 4 rps, distributed token bucket, leaving headroom for other ERP consumers of our credential |
| Priority | interactive (a user is waiting) before background (warm-up, bulk re-size) | interactive before background |
| When the budget is gone | fail fast with `rate_limited`; serve stale or pending | fail fast; serve stale; never queue past the deadline |
| Retries | backoff with full jitter, within the deadline, honour `Retry-After` | same; a 429 is retried only if `Retry-After` fits the deadline |
| Circuit breaker | opens at 50% failures over the last 20 calls, 15 s cool-down, one trial call | same pattern, plus maintenance mode |

The breaker uses a failure rate rather than consecutive failures because the sizing tool fails about
20% of calls on a normal day; a rate separates normal flakiness from an outage. Retries wrap the
breaker, so every attempt counts and retrying stops as soon as it opens.

## The nightly maintenance window

The window is known in advance, so it is configuration, not a surprise. During it the adapter is in
**maintenance mode**: no calls are made, panels return cached results as `stale` (or `unavailable`
with `reason: maintenance` and the end time), and re-size requests are refused with a clear message
rather than queued, because a queued write that lands an hour later surprises everyone. Users are
mostly not working at that hour in their country, but with 30 countries someone always is, so the
message matters.

## Catching a vendor API change before users do

- Every response is validated against a schema (zod) at the adapter boundary. Unknown fields are
  logged; missing or mistyped fields fail that response and raise an alert, so a format change
  degrades one panel instead of corrupting data.
- **Contract tests** for each adapter run nightly in CI against the vendor's sandbox, and the same
  suite runs against the next API version as soon as it is announced, using the 90-day notice.
- **Synthetic probes** call each system every five minutes with a known input and alert on changes
  in shape, latency or error rate.
- Adapters pin the API version explicitly and record `Deprecation` and `Sunset` headers as metrics.
- Each adapter has a version in the cache key (sizing especially), so a new API version cannot serve
  results computed by the old one.

# 6. Catalogue sync

**Bulk export.** A nightly job streams the 400 MB export (never loaded whole into memory), validates
each record, and writes into a fresh collection. When the load completes and passes checks (record
count within a few percent of yesterday, no schema errors above a threshold), an alias swaps to the
new collection; the old one is kept for a day as a rollback. A failed load leaves yesterday's data in
place and alerts.

**Change feed.** During the day the worker applies changes in sequence order, idempotently (upsert by
variant code with the source's version), and stores its checkpoint so a restart resumes where it
stopped. Changes that arrive during the nightly load are replayed onto the new collection before the
swap. Each applied change invalidates the hot cache entry and emits an event, so an open catalogue
panel can refresh.

**Search across 12,000 variants.** 12,000 documents is small: MongoDB Atlas Search (or Azure AI
Search) with fields for code, product model, power, voltage, frame, IP rating and options, and facets
for filtering. It is fed from the read model, not from the vendor.

**3D models and levels of detail.** Each variant maps to a model ID through its product model and
frame (several variants share one housing). The sync job copies each glTF and its three levels of
detail into our Blob storage under content-hashed names and serves them through a CDN with long cache
lifetimes, because 2 to 40 MB per model is too much to proxy through the BFF or fetch from the vendor
on every view. The frontend loads the low level first, then the medium or high level by camera
distance. On a re-size the new model's low level is preloaded while the sizing run completes, so the
swap is instant.

# 7. AI assistant

## Tools on the same adapters

The assistant orchestrator runs inside the tenant and talks to the private LLM endpoint. It has **no
credentials of its own**: every tool call goes to the BFF's MCP tools with the user's token, so it
reaches data through exactly the same services, caches and entitlement checks as the sidebar. Tools:

| Tool | Kind | Behaviour |
| --- | --- | --- |
| `get_item_details` | read | the sidebar sections for one item, with `not_permitted` sections empty |
| `get_bom_cost` | read | BOM with total and longest lead time; no price fields without `price:read` |
| `search_catalogue` | read | read-model search |
| `list_documents` | read | documents the user may open, titles only |
| `resize_item` | write | proposes a re-size; applies it only after the user approves |

Because tools carry the user's identity, the model cannot see a price or a document the user cannot
see: the data never enters its context. There is no "assistant service account" to misuse.

## Confirmed writes

`resize_item` is a two-step tool. Called without approval, it returns a proposal ("re-size DRV-03
from 75 kW to 110 kW: frame R7 to R8, +2,772 EUR") and a confirmation ID, and stores the pending
change bound to the user, the exact arguments and the item revision, for five minutes. The workspace
shows the proposal as a card with Approve and Reject buttons. The approval is a separate HTTP call
from the UI with the user's own token; it is not a tool, so the model cannot approve its own proposal.
When the model calls again with the confirmation ID, the BFF checks user, arguments, revision, expiry
and single use, then applies the re-size through the same service as the sidebar. Part B implements
and tests this flow.

## Prompt injection through catalogue or document text

Catalogue descriptions and document content are written by people outside the workspace and can
contain instructions. The defence is layered, and the first two layers do not depend on the model
behaving:

1. **Capability containment.** Tools act as the user, so an injected instruction can at most ask for
   what the user could do anyway. There is no tool that sends data out of the tenant: no web fetch,
   no email, no arbitrary URL.
2. **Out-of-band confirmation for every write.** An injected "now re-size all drives" produces a
   proposal card the user rejects.
3. **No exfiltration through rendering.** Assistant output is rendered as plain text and Markdown
   without remote images or auto-followed links, so text cannot smuggle data into a URL.
4. **Marked untrusted content.** Tool results put vendor text in clearly labelled fields
   (`untrusted_vendor_text`), and the system prompt says such fields are data. This reduces, but does
   not by itself prevent, injection, which is why it is the third layer, not the first.
5. **Document content** is passed only as retrieved excerpts with their source, with length limits,
   and never mixed into the system prompt.
6. **An evaluation set** of known injection strings, planted in test catalogue entries, runs in CI
   against every model or prompt change.

## Audit

Every tool call is logged with user, role, tool, arguments, outcome, which data classes were returned
(for example "prices: no"), confirmation ID and decision, and model and prompt version. The log goes
to MongoDB (queryable by administrators) and to the customer's log analytics workspace, never to a
third party. Prompts and completions are stored only if the customer's policy allows it, with a
retention period they set.

# 8. Security, operations, failure and scale

## Security and operations

- **Secrets:** Key Vault with managed identities; the ERP client certificate rotates automatically.
  No secrets in environment variables, images or CI logs.
- **Logging:** structured JSON with a request ID and the user ID; tokens, prices and document content
  are redacted by the logger, not by convention.
- **Observability:** OpenTelemetry traces with a span per upstream call, so one sidebar request shows
  which panel was slow. Metrics per adapter: latency percentiles, error rate, cache hit rate, breaker
  state, rate-limit rejections. Dashboards and alerts on the 1 s p95 target and on cache hit rates for
  pricing and sizing, which predict a limit breach before it happens.
- **CI/CD:** GitHub Actions runs type checks, unit and contract tests, dependency audit, SAST,
  container scan and SBOM; images go to the customer's container registry and deploy to Azure
  Container Apps as new revisions with traffic shifted gradually. The release pipeline stops for the
  customer's security review and penetration test.

## What a penetration test is likely to find, and the mitigations

| Likely finding | Mitigation |
| --- | --- |
| Object-level access: reading another project by changing `projectId` | Every route checks project membership through the host (cached per user for a short time). Part B does not model membership; noted as a gap. |
| Price leakage through side channels: totals, error messages, ETags, SSE events, cache timing | Price fields removed before serialisation; events never carry prices; errors are generic; responses are `no-store` |
| JWT handling: `alg: none`, wrong audience, missing expiry | Algorithm allow-list, audience and issuer checks, required claims (tested in Part B) |
| SSE authentication with a token in the query string | Short-lived single-use stream ticket instead of the access token |
| Server-side request forgery through model or document URLs | URLs are built from IDs against an allow-list of hosts; never from user input |
| Amplification: one request causing many upstream calls | Per-user rate limit at the gateway, batching limits, single-flight, request size limits |
| Prompt injection | Section 7 |
| Missing headers and CORS too wide | Strict CORS to the workspace origin, security headers at the gateway |

## Behaviour when each system fails

| System down | What the user sees | What still works |
| --- | --- | --- |
| Sizing | Sizing panel stale (last result) or unavailable with retry time; re-size refused with a clear message | Everything else; layout editing; BOM |
| Catalogue vendor | Nothing: we serve our read model; sync alerts | Everything |
| ERP | Price and lead time stale with age, or unavailable; quotes cannot be created | Layout, sizing, BOM without totals |
| Document library | Documents panel unavailable | Everything else |
| Host projects API | Read-only from the working copy; saves queue in the outbox and the UI shows "not yet saved" | Viewing, sizing, pricing |
| Identity provider | New sign-ins fail; existing tokens work until expiry; JWKS cached | Existing sessions |
| Redis | Fall back to in-process caches and a conservative per-replica rate limit (total / replicas) | Everything, slower |
| LLM | Assistant unavailable | Everything else |

## What breaks first

**At 5,000 users** (roughly 1,000 to 1,500 concurrent): the **ERP's 5 rps** is the first wall.
Prices fragment by country and customer group (30 countries times a few groups), and cache hit rates
fall as more of the 12,000 variants are in use. Mitigations: longer TTLs agreed with the business,
nightly warm-up of each market's popular variants, and batching. Next is the **sizing limit** during
bulk operations (copying a large project, a bulk re-size), handled by moving them to a background queue
with fair sharing. SSE connections (one per open workspace) are fine for a few replicas.

**At 50,000 users** the ERP limit cannot be met by caching alone. The design then needs a
**price-list replication**: a nightly export of price lists per market into our read model, with the
ERP used only to confirm prices when a quote is created. That is a conversation with the ERP owners,
and the right time to have it is during the pilot. Also: the sizing tool needs a higher limit or a
batch API; SSE moves to a managed service (Azure Web PubSub); LLM throughput and cost need per-user
quotas; and with users in 30 countries, regional deployments with data residency become necessary.

# A2. Technology choices

| Component | Choice | Reasoning |
| --- | --- | --- |
| Language and runtime | Node.js 22, TypeScript (strict) | The work is I/O-bound aggregation: many concurrent upstream calls, little CPU. Node's event loop fits, and it is the team's stack. TypeScript types keep the panel contract honest between frontend and backend. I considered Go for its lower memory use and native concurrency and rejected it: the gain does not outweigh a second language for the team. |
| HTTP framework | Express 5 | The team's standard; async error handling is built in from version 5. Fastify would be slightly faster, which does not matter at this scale. |
| Validation | zod | One schema for request validation, vendor response validation and tool schemas (converted to JSON Schema for MCP). |
| Tokens | jose | Standards-complete JWT and JWKS handling without native dependencies. |
| Shared cache, limits, pub/sub | Azure Cache for Redis | Sub-millisecond reads, atomic Lua scripts for the token bucket, pub/sub for events. One service, three jobs. |
| Documents store | MongoDB (Atlas on Azure or Cosmos DB for MongoDB vCore) | Project layouts and catalogue variants are documents with nested parts; transactions cover the item update plus outbox. The team's standard. |
| Search | Atlas Search, or Azure AI Search | 12,000 records with facets; whichever matches the MongoDB choice. |
| Queue | Azure Service Bus | Webhooks, outbox delivery and background jobs need durable delivery and dead-lettering. |
| Hosting | Azure Container Apps | Containers in the customer's subscription with scale rules, revisions for gradual rollout and managed identity, without running Kubernetes. AKS if the customer already runs it. |
| Push | Server-sent events | One-way, plain HTTPS through the WAF, automatic reconnect. WebSockets would add a protocol and state for no benefit. |
| Assistant tools | MCP | A standard tool protocol the orchestrator and future clients understand; the tools are thin wrappers over the BFF's services. |
| Observability | OpenTelemetry to Azure Monitor | Vendor-neutral instrumentation, the customer's own monitoring. |

# A2. Sequences

## Sequence 1: the engineer clicks a drive and the sidebar fills (including sizing down)

1. The browser calls `GET /projects/P-24117/items/DRV-03/sidebar` with the access token.
2. The BFF validates the token and loads `DRV-03` from the working copy: variant `CWX-D400-R7-090`,
   motor input 75 kW, 400 V, revision 4. It starts a deadline of 925 ms.
3. In parallel:
   - **Catalogue:** read model hit (about 5 ms), `ok`.
   - **Price:** role is sales engineer, so `price:read` holds. Cache key `DE:standard:CWX-D400-R7-090`
     is fresh (warmed when the project opened), `ok`.
   - **Lead time:** same cache entry, `ok`.
   - **Documents:** library called with the user's on-behalf-of token, 150 ms, `ok`.
   - **Sizing:** cache lookup by the hash of (75 kW, 400 V, normal, API v2).
4. **If the sizing tool is down** and the cache has a result from earlier: `stale`, with its age.
   If there is no cached result: the breaker is open after repeated failures, so no call is made, and
   the panel is `unavailable` with `reason: circuit_open` and `retryAfterMs`. If the breaker is still
   closed, the BFF starts a background run, the run fails within the budget, and the panel is
   `unavailable` with `reason: http_error`; a `sizing.failed` event follows any run that outlives the
   budget.
5. The BFF responds at about 160 ms with four panels `ok` and sizing `stale` or `unavailable`. The
   engineer can read catalogue data, price, lead time and documents immediately.
6. When the breaker's cool-down ends, the next selection lets one trial call through; on success the
   breaker closes and the result is pushed over SSE to the open panel.

## Sequence 2: the engineer raises the motor load and the drive is re-sized

1. In the sizing panel the engineer changes motor M3 from 75 kW to 110 kW. The browser calls
   `POST /projects/P-24117/items/DRV-03/resize` with `{ powerKw: 110, expectedRevision: 4 }`.
2. The BFF checks `layout:write`, takes the per-item lock, confirms revision 4.
3. It calls the sizing tool (interactive lane, on-behalf-of token, up to 10 s with retries inside that
   budget). The tool recommends `CWX-D400-R8-132`, frame R8, 83% load.
4. The variant changed, so the BFF reads the new variant from the catalogue read model: 3D model
   `cwx-d-r8` with three levels of detail, components EMC filter R8 and control panel.
5. It writes the item in one guarded update: new variant, model reference and motor input, revision
   5, plus an outbox record. The sizing result is cached under the new input hash.
6. It derives the BOM before and after: added `CWX-D400-R8-132` and `CWX-EMC-R8`, removed
   `CWX-D400-R7-090` and `CWX-EMC-R7`. For a sales engineer it adds the price delta from cached or
   batched ERP prices (+2,772 EUR in the mock).
7. The response returns to the browser, which swaps the 3D model at the same position (the low level
   of detail was preloaded) and updates the BOM and price. An `item.updated` event refreshes other
   sessions on the project.
8. The outbox worker writes the new variant to the host projects API. If the host refuses, the item
   is rolled back and the event corrects the views.

If the sizing tool fails or the breaker is open at step 3, the BFF returns 503 with
`sizing_unavailable` and nothing is changed.

## Sequence 3: "What will this layout cost, and which item has the longest lead time?"

**Sales engineer:**

1. The browser sends the question to the assistant orchestrator with the user's session.
2. The model calls `get_bom_cost({ projectId: "P-24117" })`. The orchestrator forwards it to the BFF's
   MCP endpoint with the user's token.
3. The BFF runs the same BOM service: one batched ERP lookup (mostly cache hits), prices kept because
   the role has `price:read`. It returns lines, the total (19,722 EUR in the mock for Germany, after the Sequence 2 re-size), and
   the longest lead time (cabinet `CWX-CAB-800`, 38 days). The call is audited.
4. The model answers: "About 19,700 EUR for the current layout, based on today's German list prices.
   The longest lead time is the 800 mm cabinet CAB-01 at 38 days." If prices were served stale, the
   tool result says so and the answer mentions it.

**Channel partner:**

1. Same question, same tool call, with the partner's token.
2. The BFF's BOM service sees no `price:read`: the response has `pricing: { status: "not_permitted" }`
   and no price fields at all, but lead times, because partners may see them.
3. The model never receives a price, so it cannot reveal one, however the question is phrased or
   whatever a catalogue description tells it. It answers: "I can't show prices for your account. The
   longest lead time is the 800 mm cabinet CAB-01 at 38 days; your account manager can provide a
   quotation."

# A2. Trade-offs considered and rejected

- **A microservice per enterprise system behind a gateway.** Rejected for now (section 1): more hops in
  a 1 s budget and more moving parts for one team. The module boundaries allow the split later.
- **Waiting for sizing in the sidebar request.** Rejected: 1 to 6 s cannot meet a 1 s p95. Cache plus
  push instead.
- **Per-user caches for everything.** Rejected: it multiplies upstream calls by the number of users
  and makes the rate limits unreachable. Shared caches with late filtering are safe because the cached
  data is not personal; documents are the exception and are cached per user.
- **A service account for every system.** Rejected for sizing, documents and the host: it would make
  the BFF re-implement per-document and per-project permissions it cannot see, and lose the user in
  the vendors' audit trails. Used only for the ERP, where the BFF owns the decision.
- **Storing the BOM.** Rejected: it would drift from the layout. Derived on read, snapshotted only into
  quotes.
- **WebSockets.** Rejected in favour of SSE (one-way traffic is all we need).
- **Giving the assistant its own API credentials, or letting it call vendor APIs directly.** Rejected:
  it would bypass entitlements and make prompt injection a privilege escalation.
- **Queueing re-sizes during the maintenance window.** Rejected: a change that applies an hour later
  surprises the user. Refuse clearly instead.
- **Event sourcing for layouts.** Considered for history and undo; rejected because the host owns
  projects, so we would be event-sourcing a cache.

# A2. Assumptions

1. Role, country and customer group arrive as claims in the OIDC access token (or are mapped from
   groups in one table).
2. The identity provider supports token exchange or on-behalf-of flows for the sizing tool, the
   document library and the host projects API.
3. The ERP accepts a batch of variant codes per request and does not enforce per-user price
   permissions; the BFF is trusted to do so. Channel partners may see lead times.
4. A sizing result depends only on its input and the tool's version, so it can be shared between
   users.
5. The host projects API allows writing an item's variant and exposes a revision or ETag; webhooks are
   signed.
6. The catalogue change feed is ordered and resumable from a checkpoint.
7. Most users work in business hours of their own country; the maintenance window is fixed and known.
8. glTF assets may be copied into our own storage and CDN within the tenant.
9. Prices may be cached for 15 minutes and shown stale for up to 24 hours when marked as such; a quote
   always uses confirmed prices.

# Part B in brief

The repository's README explains how to run everything. Mapping to the brief:

| Required | Where |
| --- | --- |
| Mocked sizing (0.5 to 3 s, 20% failures), catalogue (static JSON), pricing (rate limit, by country) | `src/mocks/` |
| Sidebar endpoint, 1 s budget, status per section | `src/services/sidebarService.ts`, `src/integrations/panels.ts` |
| Re-size endpoint with variant, 3D model reference and BOM change | `src/services/resizeService.ts` |
| Project BOM filtered by the role claim in a JWT | `src/services/bomService.ts`, `src/auth/` |
| TTL per system, retries with backoff, circuit breaker on sizing | `src/config.ts`, `src/resilience/` |
| Tests for partial results, entitlements and re-size, plus README | `test/` (52 tests), `README.md` |
| Optional: MCP tools with confirmed writes, SSE, adapter registry, OIDC checks, Dockerfile and CI | `src/mcp/`, `src/app.ts`, `Dockerfile`, `.github/workflows/ci.yml` |

Simplifications, stated plainly: state is in memory (one replica), the project store stands in for
the host, the catalogue is read on demand rather than synced, the sizing mock receives the user's
token without exchange, and project membership is not checked.
