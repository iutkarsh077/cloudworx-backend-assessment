import type { EventBus } from '../lib/eventBus.js';
import { UpstreamError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import type { CatalogueClient } from './catalogueClient.js';
import { type PanelProvider, type Section, unavailable } from './panel.js';
import type { PricingClient } from './pricingClient.js';
import { sizingKey, type SizingClient } from './sizingClient.js';

const reasonOf = (error: unknown): string => (error instanceof UpstreamError ? error.code : 'error');

/** Catalogue panel: technical data, options and the 3D model reference. */
export function cataloguePanel(catalogue: CatalogueClient): PanelProvider {
  return {
    id: 'catalogue',
    title: 'Catalogue',
    appliesTo: () => true,
    async load({ item, deadline }): Promise<Section> {
      try {
        const fetched = await catalogue.getVariant(item.variantCode, deadline);
        return {
          status: fetched.freshness === 'fresh' ? 'ok' : 'stale',
          data: fetched.data,
          meta: { source: 'catalogue', fetchedAt: fetched.fetchedAt, ageMs: fetched.ageMs },
        };
      } catch (error) {
        return unavailable('catalogue', reasonOf(error));
      }
    },
  };
}

/**
 * Sizing panel. A sizing run takes longer than the whole sidebar budget, so the panel never
 * waits for one: it serves the cached result for the item's current input, starts a run in
 * the background when there is none, and the result is pushed over SSE when it lands.
 */
export function sizingPanel(sizing: SizingClient, events: EventBus): PanelProvider {
  return {
    id: 'sizing',
    title: 'Sizing',
    requires: 'sizing:run',
    appliesTo: (item) => item.kind === 'drive' && item.sizingInput !== undefined,
    async load({ item, project, principal, deadline }) {
      const input = item.sizingInput!;
      const hit = sizing.cached(input);
      const data = (result: NonNullable<typeof hit>['value']) => ({
        input,
        result,
        matchesPlacedVariant: result.recommendedVariant === item.variantCode,
      });
      if (hit?.fresh) {
        return {
          status: 'ok',
          data: data(hit.value),
          meta: { source: 'sizing', fetchedAt: new Date(hit.storedAt).toISOString(), ageMs: hit.ageMs },
        };
      }

      if (sizing.breaker.getState() === 'open') {
        const retryAfterMs = sizing.breaker.retryAfterMs();
        return hit
          ? { status: 'stale', data: data(hit.value), meta: { source: 'sizing', reason: 'circuit_open', ageMs: hit.ageMs, retryAfterMs } }
          : unavailable('sizing', 'circuit_open', { retryAfterMs });
      }

      const run = sizing.run(input, principal, { budgetMs: 15_000, priority: 'interactive' });
      // Whatever happens to this request, report the run's outcome to the panel.
      run.then(
        (result) =>
          events.publish({
            type: 'sizing.completed',
            projectId: project.projectId,
            itemId: item.itemId,
            inputKey: sizingKey(input),
            result: {
              recommendedVariant: result.recommendedVariant,
              frame: result.frame,
              loadPercent: result.loadPercent,
              toolVersion: result.toolVersion,
            },
          }),
        (error) => {
          logger.info('background sizing run failed', { itemId: item.itemId, reason: reasonOf(error) });
          events.publish({
            type: 'sizing.failed',
            projectId: project.projectId,
            itemId: item.itemId,
            inputKey: sizingKey(input),
            reason: reasonOf(error),
          });
        },
      );

      const waitMs = deadline.remaining();
      const quick = await Promise.race([
        run.then((result) => ({ result }), (error: unknown) => ({ error })),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), waitMs)),
      ]);
      if (quick && 'result' in quick) {
        return { status: 'ok', data: data(quick.result), meta: { source: 'sizing', fetchedAt: new Date().toISOString(), ageMs: 0 } };
      }
      const pending = quick === null; // still running: result will arrive over SSE
      const reason = quick && 'error' in quick ? reasonOf(quick.error) : 'slow_upstream';
      return hit
        ? { status: 'stale', data: data(hit.value), meta: { source: 'sizing', reason, ageMs: hit.ageMs, pending } }
        : unavailable('sizing', reason, { pending });
    },
  };
}

/**
 * Price and lead time come from the same ERP call but are separate panels with separate
 * permissions: channel partners see availability (lead time) but must never see a price.
 * Both read through the same cache and single-flight, so the ERP is called once.
 */
function erpPanel(pricing: PricingClient, kind: 'price' | 'leadTime'): PanelProvider {
  return {
    id: kind,
    title: kind === 'price' ? 'Price' : 'Lead time',
    requires: kind === 'price' ? 'price:read' : 'leadtime:read',
    appliesTo: () => true,
    async load({ item, principal, deadline }) {
      const lookups = await pricing.getPrices(
        [item.variantCode],
        { country: principal.country, customerGroup: principal.customerGroup },
        deadline,
      );
      const lookup = lookups.get(item.variantCode);
      if (!lookup || lookup.status === 'unavailable') {
        return unavailable('pricing', lookup?.status === 'unavailable' ? lookup.reason : 'unknown');
      }
      const { price } = lookup;
      const data =
        kind === 'price'
          ? { variantCode: price.variantCode, unitPrice: price.unitPrice, currency: price.currency, validUntil: price.validUntil }
          : { variantCode: price.variantCode, leadTimeDays: price.leadTimeDays };
      return { status: lookup.status, data, meta: { source: 'pricing', ageMs: lookup.ageMs } };
    },
  };
}

export const pricePanel = (pricing: PricingClient) => erpPanel(pricing, 'price');
export const leadTimePanel = (pricing: PricingClient) => erpPanel(pricing, 'leadTime');
