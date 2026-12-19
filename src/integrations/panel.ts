import type { Permission } from '../auth/entitlements.js';
import type { PlacedItem, Principal, Project } from '../domain/types.js';
import type { Deadline } from '../resilience/deadline.js';

/**
 * The contract between a sidebar panel and the backend. Every panel gets the same envelope, so
 * the frontend renders any panel (including ones added later) with the same four states.
 */
export type SectionStatus = 'ok' | 'stale' | 'unavailable' | 'not_permitted';

export interface Section<T = unknown> {
  status: SectionStatus;
  /** Present for ok and stale; absent otherwise. */
  data?: T;
  meta: {
    source: string;
    fetchedAt?: string;
    ageMs?: number;
    /** Machine-readable reason for stale / unavailable / not_permitted. */
    reason?: string;
    /** A newer result is being computed and will arrive over the event stream. */
    pending?: boolean;
    /** When it is worth asking again (circuit breaker or rate limit). */
    retryAfterMs?: number;
  };
}

export interface PanelContext {
  principal: Principal;
  project: Project;
  item: PlacedItem;
  deadline: Deadline;
}

/**
 * One panel = one file implementing this interface, registered in `registry.ts`. Adding a
 * sixth tool (for example a harmonics calculator) means a new adapter + a new provider; the
 * sidebar service and the other panels do not change.
 */
export interface PanelProvider {
  id: string;
  title: string;
  /** Permission needed to see this panel at all. Checked before the system is called. */
  requires?: Permission;
  /** Whether the panel makes sense for this item (e.g. sizing applies to drives only). */
  appliesTo(item: PlacedItem): boolean;
  load(context: PanelContext): Promise<Section>;
}

export const unavailable = (source: string, reason: string, extra: Partial<Section['meta']> = {}): Section => ({
  status: 'unavailable',
  meta: { source, reason, ...extra },
});
