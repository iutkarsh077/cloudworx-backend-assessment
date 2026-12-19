/**
 * Shared domain types. The stable identity of a placed item is (projectId, itemId): the 3D
 * scene node, the sizing result, the BOM line and the price all hang off that key. The
 * catalogue variant is an attribute of the item that can change (on re-size); the identity
 * never does.
 */

export type Role = 'sales_engineer' | 'channel_partner' | 'administrator';

export interface Principal {
  userId: string;
  role: Role;
  /** ISO 3166-1 alpha-2, used for price lists. */
  country: string;
  customerGroup: string;
  /** The raw bearer token, forwarded (or exchanged) when calling systems on the user's behalf. */
  token: string;
}

export type ItemKind = 'drive' | 'cabinet' | 'accessory';

export interface CatalogueVariant {
  code: string;
  productModel: string;
  kind: ItemKind;
  name: string;
  frame?: string;
  ratedPowerKw?: number;
  voltageV?: number;
  ipRating?: string;
  options?: string[];
  dimensionsMm?: { width: number; height: number; depth: number };
  weightKg?: number;
  /** Free text from the vendor. Treated as untrusted when shown to the LLM. */
  description?: string;
  model3d?: ModelRef;
  bomComponents: Array<{ code: string; quantity: number }>;
}

export interface ModelRef {
  modelId: string;
  lods: { high: string; medium: string; low: string };
}

export type Duty = 'normal' | 'heavy';

export interface SizingInput {
  motorId: string;
  powerKw: number;
  voltageV: number;
  duty: Duty;
}

export interface SizingResult {
  recommendedVariant: string;
  frame: string;
  loadPercent: number;
  toolVersion: string;
  calculatedAt: string;
}

export interface PlacedItem {
  itemId: string;
  kind: ItemKind;
  label: string;
  variantCode: string;
  modelRef: ModelRef | null;
  /** Only drives are sized. */
  sizingInput?: SizingInput;
  position: { x: number; y: number; rotation: number };
  /** Incremented on every change; used for optimistic concurrency. */
  revision: number;
}

export interface Project {
  projectId: string;
  name: string;
  items: PlacedItem[];
}

export interface Price {
  variantCode: string;
  currency: string;
  unitPrice: number;
  leadTimeDays: number;
  /** Prices from the ERP are quoted with a validity window. */
  validUntil: string;
}

export interface BomLine {
  variantCode: string;
  name: string;
  quantity: number;
  /** Which placed items contribute to this line. */
  itemIds: string[];
  unitPrice?: number;
  lineTotal?: number;
  currency?: string;
  leadTimeDays?: number;
}
