import { can } from '../auth/entitlements.js';
import type { PlacedItem, Principal } from '../domain/types.js';
import type { ProjectStore } from '../domain/projectStore.js';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { type Section, unavailable } from '../integrations/panel.js';
import type { PanelRegistry } from '../integrations/registry.js';
import { Deadline } from '../resilience/deadline.js';

export interface SidebarResponse {
  projectId: string;
  item: Pick<PlacedItem, 'itemId' | 'kind' | 'label' | 'variantCode' | 'modelRef' | 'revision'>;
  sections: Record<string, Section>;
  budgetMs: number;
  elapsedMs: number;
}

/**
 * Fan-out for one selected item. Every panel runs in parallel under one deadline; whatever is
 * not back in time is reported as unavailable instead of holding up the others. The response
 * always arrives within the budget, with a status per section.
 */
export class SidebarService {
  constructor(
    private readonly projects: ProjectStore,
    private readonly panels: PanelRegistry,
    private readonly budgetMs: number,
  ) {}

  async forItem(principal: Principal, projectId: string, itemId: string): Promise<SidebarResponse> {
    const started = Date.now();
    const project = this.projects.getProject(projectId);
    const item = project?.items.find((candidate) => candidate.itemId === itemId);
    if (!project || !item) throw new AppError(404, 'item_not_found', `No item ${itemId} in project ${projectId}`);

    // Panels are expected to honour this deadline themselves. The hard timeout below fires a
    // little later and only catches a panel that does not; both stay inside the budget.
    const deadline = new Deadline(Math.max(50, this.budgetMs - 75));
    const hardStopMs = () => deadline.remaining() + 25;
    const providers = this.panels.all().filter((provider) => provider.appliesTo(item));

    const settled = await Promise.all(
      providers.map(async (provider): Promise<[string, Section]> => {
        if (provider.requires && !can(principal, provider.requires)) {
          // Decided before any call: the system is never asked for data the user may not see.
          return [provider.id, { status: 'not_permitted', meta: { source: provider.id, reason: 'missing_permission' } }];
        }
        let timer: NodeJS.Timeout | undefined;
        try {
          const timeout = new Promise<Section>((resolve) => {
            timer = setTimeout(() => resolve(unavailable(provider.id, 'timeout')), hardStopMs());
          });
          return [provider.id, await Promise.race([provider.load({ principal, project, item, deadline }), timeout])];
        } catch (error) {
          logger.warn('panel failed unexpectedly', { panel: provider.id, error: (error as Error).message });
          return [provider.id, unavailable(provider.id, 'internal_error')];
        } finally {
          clearTimeout(timer);
        }
      }),
    );

    return {
      projectId,
      item: {
        itemId: item.itemId,
        kind: item.kind,
        label: item.label,
        variantCode: item.variantCode,
        modelRef: item.modelRef,
        revision: item.revision,
      },
      sections: Object.fromEntries(settled),
      budgetMs: this.budgetMs,
      elapsedMs: Date.now() - started,
    };
  }
}
