import type { PanelProvider } from './panel.js';

/**
 * Ordered list of sidebar panels. The sidebar service iterates this and knows nothing about
 * individual systems; a new tool is one new provider file plus one `register` call at startup.
 */
export class PanelRegistry {
  private readonly providers = new Map<string, PanelProvider>();

  register(provider: PanelProvider): this {
    if (this.providers.has(provider.id)) throw new Error(`Panel ${provider.id} is already registered`);
    this.providers.set(provider.id, provider);
    return this;
  }

  all(): PanelProvider[] {
    return [...this.providers.values()];
  }
}
