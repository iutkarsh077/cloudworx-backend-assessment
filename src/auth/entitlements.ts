import type { Principal, Role } from '../domain/types.js';

/**
 * Field-level entitlements, enforced in the backend before data is serialised. Hiding a field
 * in the UI is not enough: anything sent to the browser (or to the LLM) is visible.
 */
export type Permission = 'price:read' | 'leadtime:read' | 'sizing:run' | 'layout:write';

const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  sales_engineer: new Set(['price:read', 'leadtime:read', 'sizing:run', 'layout:write']),
  administrator: new Set(['price:read', 'leadtime:read', 'sizing:run', 'layout:write']),
  // Channel partners configure layouts and see availability, but must never see prices.
  channel_partner: new Set(['leadtime:read', 'sizing:run', 'layout:write']),
};

export function can(principal: Pick<Principal, 'role'>, permission: Permission): boolean {
  return ROLE_PERMISSIONS[principal.role]?.has(permission) ?? false;
}
