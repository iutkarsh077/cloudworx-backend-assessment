import { can } from '../auth/entitlements.js';
import type { BomLine, CatalogueVariant, Principal, Project } from '../domain/types.js';
import type { ProjectStore } from '../domain/projectStore.js';
import { AppError } from '../lib/errors.js';
import type { CatalogueClient } from '../integrations/catalogueClient.js';
import type { SectionStatus } from '../integrations/panel.js';
import type { PricingClient } from '../integrations/pricingClient.js';
import { Deadline } from '../resilience/deadline.js';

export interface BomResponse {
  projectId: string;
  lines: BomLine[];
  pricing: {
    status: SectionStatus;
    currency?: string;
    total?: number;
    /** Lines without a price (ERP down or no price list entry). */
    unpricedLines?: string[];
  };
  leadTime: {
    status: SectionStatus;
    longestLeadTimeDays?: number;
    longestLeadTimeVariant?: string;
  };
  warnings: string[];
}

/** Quantities per variant code, with the items that contribute to each line. */
export function explodeBom(project: Project, variants: Map<string, CatalogueVariant | undefined>): BomLine[] {
  const lines = new Map<string, BomLine>();
  const add = (code: string, quantity: number, itemId: string) => {
    const line = lines.get(code) ?? { variantCode: code, name: variants.get(code)?.name ?? code, quantity: 0, itemIds: [] };
    line.quantity += quantity;
    if (!line.itemIds.includes(itemId)) line.itemIds.push(itemId);
    lines.set(code, line);
  };
  for (const item of project.items) {
    add(item.variantCode, 1, item.itemId);
    for (const component of variants.get(item.variantCode)?.bomComponents ?? []) {
      add(component.code, component.quantity, item.itemId);
    }
  }
  return [...lines.values()].sort((a, b) => a.variantCode.localeCompare(b.variantCode));
}

/**
 * Project bill of materials. Prices are filtered by the caller's entitlement *here*, before
 * serialisation: for a role without price:read the response simply has no price fields.
 */
export class BomService {
  constructor(
    private readonly projects: ProjectStore,
    private readonly catalogue: CatalogueClient,
    private readonly pricing: PricingClient,
  ) {}

  async forProject(principal: Principal, projectId: string, budgetMs = 2_000): Promise<BomResponse> {
    const project = this.projects.getProject(projectId);
    if (!project) throw new AppError(404, 'project_not_found', `No project ${projectId}`);
    return this.build(principal, project, new Deadline(budgetMs));
  }

  async build(principal: Principal, project: Project, deadline: Deadline): Promise<BomResponse> {
    const warnings: string[] = [];
    const variants = await this.loadVariants(project.items.map((item) => item.variantCode), deadline, warnings);
    // Components are known only after the parent variants are loaded.
    const componentCodes = [...variants.values()].flatMap((variant) => variant?.bomComponents.map((c) => c.code) ?? []);
    for (const [code, variant] of await this.loadVariants(componentCodes, deadline, warnings)) variants.set(code, variant);

    const lines = explodeBom(project, variants);
    const showPrices = can(principal, 'price:read');
    const showLeadTimes = can(principal, 'leadtime:read');
    const response: BomResponse = {
      projectId: project.projectId,
      lines,
      pricing: { status: 'not_permitted' },
      leadTime: { status: 'not_permitted' },
      warnings,
    };
    if (!showPrices && !showLeadTimes) return response;

    const lookups = await this.pricing.getPrices(
      lines.map((line) => line.variantCode),
      { country: principal.country, customerGroup: principal.customerGroup },
      deadline,
    );

    let total = 0;
    let currency: string | undefined;
    let anyStale = false;
    const unpriced: string[] = [];
    let longest: { days: number; code: string } | undefined;
    for (const line of lines) {
      const lookup = lookups.get(line.variantCode);
      if (!lookup || lookup.status === 'unavailable') {
        unpriced.push(line.variantCode);
        continue;
      }
      anyStale ||= lookup.status === 'stale';
      const { price } = lookup;
      if (showLeadTimes) {
        line.leadTimeDays = price.leadTimeDays;
        if (!longest || price.leadTimeDays > longest.days) longest = { days: price.leadTimeDays, code: line.variantCode };
      }
      if (showPrices) {
        line.unitPrice = price.unitPrice;
        line.currency = price.currency;
        line.lineTotal = Math.round(price.unitPrice * line.quantity * 100) / 100;
        total += line.lineTotal;
        currency = price.currency;
      }
    }
    const status: SectionStatus =
      unpriced.length === lines.length ? 'unavailable' : anyStale || unpriced.length > 0 ? 'stale' : 'ok';
    if (unpriced.length > 0) warnings.push(`No current ERP data for ${unpriced.length} line(s); totals are partial.`);
    if (showPrices) {
      response.pricing = { status, currency, total: Math.round(total * 100) / 100, unpricedLines: unpriced };
    }
    if (showLeadTimes) {
      response.leadTime = { status, longestLeadTimeDays: longest?.days, longestLeadTimeVariant: longest?.code };
    }
    return response;
  }

  private async loadVariants(codes: string[], deadline: Deadline, warnings: string[]) {
    const fetched = await this.catalogue.getVariants(codes, deadline);
    const variants = new Map<string, CatalogueVariant | undefined>();
    for (const [code, result] of fetched) {
      if ('error' in result) {
        warnings.push(`Catalogue data missing for ${code}; its components are not in the BOM.`);
        variants.set(code, undefined);
      } else {
        variants.set(code, result.data);
      }
    }
    return variants;
  }
}
