import { z } from 'zod';
import { can } from '../auth/entitlements.js';
import type { BomLine, ModelRef, Principal, SizingInput, SizingResult } from '../domain/types.js';
import type { ProjectStore } from '../domain/projectStore.js';
import type { EventBus } from '../lib/eventBus.js';
import { AppError, UpstreamError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import type { CatalogueClient } from '../integrations/catalogueClient.js';
import type { PricingClient } from '../integrations/pricingClient.js';
import type { SizingClient } from '../integrations/sizingClient.js';
import { Deadline } from '../resilience/deadline.js';
import { BomService } from './bomService.js';

export const resizeRequestSchema = z.object({
  powerKw: z.number().positive().max(5_000),
  voltageV: z.union([z.literal(400), z.literal(690)]).optional(),
  duty: z.enum(['normal', 'heavy']).optional(),
  /** Optimistic concurrency: the item revision the user was looking at. */
  expectedRevision: z.number().int().positive().optional(),
});
export type ResizeRequest = z.infer<typeof resizeRequestSchema>;

export interface BomChange {
  added: BomLine[];
  removed: BomLine[];
  changed: Array<{ variantCode: string; quantityBefore: number; quantityAfter: number }>;
}

export interface ResizeResponse {
  projectId: string;
  itemId: string;
  revision: number;
  variantChanged: boolean;
  previous: { variantCode: string; modelRef: ModelRef | null; sizingInput: SizingInput };
  current: { variantCode: string; modelRef: ModelRef | null; sizingInput: SizingInput };
  sizing: SizingResult;
  bomChange: BomChange;
  /** Price effect of the change, only for roles allowed to see prices. */
  priceDelta?: { status: 'ok' | 'stale' | 'unavailable'; currency?: string; amount?: number };
}

export function diffBom(before: BomLine[], after: BomLine[]): BomChange {
  const index = (lines: BomLine[]) => new Map(lines.map((line) => [line.variantCode, line]));
  const was = index(before);
  const now = index(after);
  const change: BomChange = { added: [], removed: [], changed: [] };
  for (const [code, line] of now) {
    const old = was.get(code);
    if (!old) change.added.push(line);
    else if (old.quantity !== line.quantity)
      change.changed.push({ variantCode: code, quantityBefore: old.quantity, quantityAfter: line.quantity });
  }
  for (const [code, line] of was) if (!now.has(code)) change.removed.push(line);
  return change;
}

/**
 * Re-size flow. Consistency rules:
 *  - one re-size per item at a time (per-item lock) and an optimistic revision check, so two
 *    clicks or two users cannot interleave;
 *  - the item is changed only after both the sizing result *and* the catalogue data for the
 *    new variant (its 3D model reference and BOM components) are in hand: variant, 3D model
 *    and BOM always move together or not at all;
 *  - the sizing result is cached under the new input, so the sidebar shows it immediately.
 */
export class ResizeService {
  private readonly bom: BomService;

  constructor(
    private readonly projects: ProjectStore,
    private readonly sizing: SizingClient,
    private readonly catalogue: CatalogueClient,
    private readonly pricing: PricingClient,
    private readonly events: EventBus,
    private readonly timeoutMs: number,
  ) {
    this.bom = new BomService(projects, catalogue, pricing);
  }

  async resize(principal: Principal, projectId: string, itemId: string, request: ResizeRequest): Promise<ResizeResponse> {
    if (!can(principal, 'layout:write') || !can(principal, 'sizing:run')) {
      throw new AppError(403, 'not_permitted', 'You are not allowed to re-size items');
    }
    return this.projects.withItemLock(projectId, itemId, async () => {
      const project = this.projects.getProject(projectId);
      const item = project?.items.find((candidate) => candidate.itemId === itemId);
      if (!project || !item) throw new AppError(404, 'item_not_found', `No item ${itemId} in project ${projectId}`);
      if (item.kind !== 'drive' || !item.sizingInput) {
        throw new AppError(422, 'not_sizable', `${itemId} is not a drive and cannot be re-sized`);
      }
      if (request.expectedRevision !== undefined && request.expectedRevision !== item.revision) {
        throw new AppError(409, 'revision_conflict', `${itemId} changed since you loaded it`, {
          currentRevision: item.revision,
        });
      }

      const input: SizingInput = {
        ...item.sizingInput,
        powerKw: request.powerKw,
        voltageV: request.voltageV ?? item.sizingInput.voltageV,
        duty: request.duty ?? item.sizingInput.duty,
      };

      const deadline = new Deadline(this.timeoutMs);
      let sizing: SizingResult;
      try {
        sizing = await this.sizing.run(input, principal, { budgetMs: this.timeoutMs, priority: 'interactive' });
      } catch (error) {
        throw this.upstreamToAppError(error, 'The sizing tool could not size this drive right now. Nothing was changed.');
      }

      const variantChanged = sizing.recommendedVariant !== item.variantCode;
      let modelRef = item.modelRef;
      if (variantChanged) {
        try {
          const variant = await this.catalogue.getVariant(sizing.recommendedVariant, deadline);
          modelRef = variant.data.model3d ?? null;
        } catch (error) {
          throw this.upstreamToAppError(error, 'The catalogue has no data for the new variant yet. Nothing was changed.');
        }
      }

      const before = await this.bom.build(principal, project, deadline);
      const updated = this.projects.updateItem(projectId, itemId, item.revision, (target) => {
        target.sizingInput = input;
        target.variantCode = sizing.recommendedVariant;
        target.modelRef = modelRef;
      });
      if (!updated) throw new AppError(409, 'revision_conflict', `${itemId} changed during the re-size`);
      // Production: write the new variant back to the host projects API here (outbox pattern),
      // so the host stays the source of truth for the saved layout.

      const after = await this.bom.build(principal, this.projects.getProject(projectId)!, deadline);
      const response: ResizeResponse = {
        projectId,
        itemId,
        revision: updated.revision,
        variantChanged,
        previous: { variantCode: item.variantCode, modelRef: item.modelRef, sizingInput: item.sizingInput },
        current: { variantCode: updated.variantCode, modelRef: updated.modelRef, sizingInput: input },
        sizing,
        bomChange: diffBom(before.lines, after.lines),
      };
      if (can(principal, 'price:read')) {
        const ok = before.pricing.status !== 'unavailable' && after.pricing.status !== 'unavailable';
        response.priceDelta = ok
          ? {
              status: before.pricing.status === 'ok' && after.pricing.status === 'ok' ? 'ok' : 'stale',
              currency: after.pricing.currency,
              amount: Math.round(((after.pricing.total ?? 0) - (before.pricing.total ?? 0)) * 100) / 100,
            }
          : { status: 'unavailable' };
      }

      this.events.publish({
        type: 'item.updated',
        projectId,
        itemId,
        revision: updated.revision,
        variantCode: updated.variantCode,
      });
      logger.info('item re-sized', { projectId, itemId, user: principal.userId, from: item.variantCode, to: updated.variantCode });
      return response;
    });
  }

  private upstreamToAppError(error: unknown, message: string): AppError {
    if (error instanceof UpstreamError) {
      return new AppError(503, `${error.system}_unavailable`, message, {
        reason: error.code,
        retryAfterMs: error.options.retryAfterMs,
      });
    }
    return error instanceof AppError ? error : new AppError(500, 'internal_error', message);
  }
}
