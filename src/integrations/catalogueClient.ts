import type { SystemConfig } from '../config.js';
import type { CatalogueVariant } from '../domain/types.js';
import { fetchJson } from '../lib/http.js';
import { cachedCall, type Fetched } from '../resilience/cachedCall.js';
import { Deadline } from '../resilience/deadline.js';
import { retry } from '../resilience/retry.js';
import { TtlCache } from '../resilience/ttlCache.js';

/**
 * Catalogue adapter. Catalogue data is public within the company and identical for every
 * user, so one shared cache serves all sessions.
 *
 * Production note: instead of calling the catalogue on demand, a sync worker loads the nightly
 * bulk export and applies the daytime change feed into our own read model (MongoDB + search
 * index). This adapter would then read that read model, and the vendor API is only touched by
 * the sync worker. The on-demand version is kept here because the mock is a static JSON file.
 */
export class CatalogueClient {
  readonly system = 'catalogue';
  private readonly cache: TtlCache<CatalogueVariant>;

  constructor(private readonly config: SystemConfig) {
    this.cache = new TtlCache('catalogue', config.ttlMs, config.staleTtlMs);
  }

  getVariant(code: string, deadline: Deadline): Promise<Fetched<CatalogueVariant>> {
    return cachedCall(this.cache, code, () =>
      retry(
        () =>
          fetchJson<{ variant: CatalogueVariant }>(
            this.system,
            `${this.config.baseUrl}/v1/variants/${encodeURIComponent(code)}`,
            { signal: deadline.signal(this.config.timeoutMs) },
          ).then((body) => body.variant),
        { policy: this.config.retry, deadline },
      ),
    );
  }

  /** Fetch several variants in parallel; failures are reported per code, not thrown. */
  async getVariants(
    codes: string[],
    deadline: Deadline,
  ): Promise<Map<string, Fetched<CatalogueVariant> | { error: unknown }>> {
    const unique = [...new Set(codes)];
    const results = await Promise.allSettled(unique.map((code) => this.getVariant(code, deadline)));
    return new Map(
      unique.map((code, index) => {
        const result = results[index]!;
        return [code, result.status === 'fulfilled' ? result.value : { error: result.reason }];
      }),
    );
  }
}
