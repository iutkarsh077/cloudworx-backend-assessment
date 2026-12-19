import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Principal } from '../domain/types.js';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import type { BomService } from '../services/bomService.js';
import type { ResizeService } from '../services/resizeService.js';
import type { SidebarService } from '../services/sidebarService.js';
import type { ProjectStore } from '../domain/projectStore.js';

/**
 * Assistant tools. They are thin wrappers over the *same* services the sidebar uses, called
 * with the *user's* principal, so the model can never see a price or document the user could
 * not see: there is no privileged path for the assistant.
 *
 * Writes (resize_item) are two-step. The model can only *propose* a change; the user approves
 * it through a separate endpoint that the UI calls with the user's own token. The approval is
 * bound to the user, the exact arguments and the item revision, expires, and works once.
 */

export const toolInputSchemas = {
  get_item_details: z.object({ projectId: z.string(), itemId: z.string() }),
  get_bom_cost: z.object({ projectId: z.string() }),
  resize_item: z.object({
    projectId: z.string(),
    itemId: z.string(),
    powerKw: z.number().positive(),
    voltageV: z.union([z.literal(400), z.literal(690)]).optional(),
    duty: z.enum(['normal', 'heavy']).optional(),
    confirmationId: z.string().optional(),
  }),
};
export type ToolName = keyof typeof toolInputSchemas;

export const toolDescriptions: Record<ToolName, string> = {
  get_item_details:
    'Catalogue data, sizing result, price and lead time for one placed item. Sections the user may not see come back as not_permitted.',
  get_bom_cost:
    'Bill of materials for the project with line prices, total cost and the longest lead time, filtered by what the user may see.',
  resize_item:
    'Propose re-sizing a drive for a new motor power. Returns a confirmation request; the change is applied only after the user approves it in the UI and the tool is called again with the confirmationId.',
};

interface PendingConfirmation {
  id: string;
  userId: string;
  args: Omit<z.infer<typeof toolInputSchemas.resize_item>, 'confirmationId'>;
  itemRevision: number;
  status: 'pending' | 'approved' | 'used' | 'rejected';
  expiresAt: number;
  summary: string;
}

export interface AuditEntry {
  at: string;
  userId: string;
  role: string;
  tool: string;
  args: unknown;
  outcome: string;
}

const CONFIRMATION_TTL_MS = 5 * 60_000;

export class AssistantTools {
  private readonly confirmations = new Map<string, PendingConfirmation>();
  readonly audit: AuditEntry[] = [];

  constructor(
    private readonly deps: {
      sidebar: SidebarService;
      bom: BomService;
      resize: ResizeService;
      projects: ProjectStore;
    },
  ) {}

  definitions() {
    return (Object.keys(toolInputSchemas) as ToolName[]).map((name) => ({
      name,
      description: toolDescriptions[name],
      inputSchema: z.toJSONSchema(toolInputSchemas[name]),
    }));
  }

  async call(principal: Principal, name: string, rawArgs: unknown): Promise<unknown> {
    if (!(name in toolInputSchemas)) throw new AppError(404, 'unknown_tool', `No tool called ${name}`);
    const tool = name as ToolName;
    const parsed = toolInputSchemas[tool].safeParse(rawArgs);
    if (!parsed.success) {
      this.record(principal, tool, rawArgs, 'invalid_arguments');
      throw new AppError(400, 'invalid_arguments', 'Tool arguments are invalid', z.treeifyError(parsed.error));
    }
    try {
      const result = await this.dispatch(principal, tool, parsed.data);
      this.record(principal, tool, parsed.data, (result as { status?: string }).status ?? 'ok');
      return result;
    } catch (error) {
      this.record(principal, tool, parsed.data, error instanceof AppError ? error.code : 'error');
      throw error;
    }
  }

  /** Called by the UI on the user's click, with the user's token. Never exposed as a tool. */
  approve(principal: Principal, confirmationId: string, decision: 'approve' | 'reject'): PendingConfirmation {
    const pending = this.confirmations.get(confirmationId);
    if (!pending || pending.userId !== principal.userId) {
      throw new AppError(404, 'confirmation_not_found', 'No such confirmation for this user');
    }
    if (pending.status !== 'pending' || Date.now() > pending.expiresAt) {
      throw new AppError(409, 'confirmation_closed', 'This confirmation is no longer open');
    }
    pending.status = decision === 'approve' ? 'approved' : 'rejected';
    this.record(principal, 'confirmation', { confirmationId }, pending.status);
    return pending;
  }

  private async dispatch(principal: Principal, tool: ToolName, args: any): Promise<unknown> {
    switch (tool) {
      case 'get_item_details': {
        const sidebar = await this.deps.sidebar.forItem(principal, args.projectId, args.itemId);
        return { status: 'ok', ...markUntrusted(sidebar) };
      }
      case 'get_bom_cost': {
        const bom = await this.deps.bom.forProject(principal, args.projectId);
        return { status: 'ok', ...bom };
      }
      case 'resize_item':
        return this.resize(principal, args);
    }
  }

  private async resize(principal: Principal, args: z.infer<typeof toolInputSchemas.resize_item>) {
    const { confirmationId, ...change } = args;
    if (!confirmationId) {
      const item = this.deps.projects.getItem(change.projectId, change.itemId);
      if (!item) throw new AppError(404, 'item_not_found', `No item ${change.itemId}`);
      const pending: PendingConfirmation = {
        id: randomUUID(),
        userId: principal.userId,
        args: change,
        itemRevision: item.revision,
        status: 'pending',
        expiresAt: Date.now() + CONFIRMATION_TTL_MS,
        summary: `Re-size ${item.itemId} (${item.label}) from ${item.sizingInput?.powerKw ?? '?'} kW to ${change.powerKw} kW`,
      };
      this.confirmations.set(pending.id, pending);
      return {
        status: 'confirmation_required',
        confirmationId: pending.id,
        summary: pending.summary,
        expiresAt: new Date(pending.expiresAt).toISOString(),
        note: 'Ask the user to approve this change in the workspace. Do not call resize_item again until they have.',
      };
    }

    const pending = this.confirmations.get(confirmationId);
    if (!pending || pending.userId !== principal.userId) {
      throw new AppError(404, 'confirmation_not_found', 'No such confirmation for this user');
    }
    if (JSON.stringify(sortKeys(pending.args)) !== JSON.stringify(sortKeys(change))) {
      throw new AppError(409, 'confirmation_mismatch', 'Arguments differ from what the user approved');
    }
    if (pending.status === 'used') throw new AppError(409, 'confirmation_used', 'This approval has already been used');
    if (Date.now() > pending.expiresAt) throw new AppError(409, 'confirmation_expired', 'Confirmation expired');
    if (pending.status !== 'approved') {
      return { status: pending.status === 'rejected' ? 'rejected_by_user' : 'awaiting_user_approval', confirmationId };
    }
    pending.status = 'used';
    const result = await this.deps.resize.resize(principal, change.projectId, change.itemId, {
      powerKw: change.powerKw,
      voltageV: change.voltageV,
      duty: change.duty,
      expectedRevision: pending.itemRevision,
    });
    return { status: 'applied', ...result };
  }

  private record(principal: Principal, tool: string, args: unknown, outcome: string): void {
    const entry: AuditEntry = { at: new Date().toISOString(), userId: principal.userId, role: principal.role, tool, args, outcome };
    this.audit.push(entry);
    if (this.audit.length > 10_000) this.audit.shift();
    logger.info('assistant tool call', { ...entry });
  }
}

const sortKeys = (value: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)));

/**
 * Vendor free text (catalogue descriptions, later document content) reaches the model only
 * inside a clearly labelled field, so the system prompt can tell the model to treat it as data.
 * This is one layer; the real defence is that tools act with the user's permissions and
 * writes need the user's approval, so an injected instruction cannot exceed what the user can do.
 */
function markUntrusted<T extends { sections: Record<string, { data?: unknown }> }>(sidebar: T): T {
  const catalogue = sidebar.sections.catalogue?.data as { description?: string } | undefined;
  if (catalogue?.description !== undefined) {
    const { description, ...rest } = catalogue as Record<string, unknown>;
    sidebar.sections.catalogue!.data = { ...rest, untrusted_vendor_text: { description } };
  }
  return sidebar;
}
