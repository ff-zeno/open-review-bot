import type { ProviderUsageDetail } from "./provider-costs.ts";

/** Finder input for one `provider/model`: cache reads against all input (uncached + cache write + cache read). */
export type ModelCacheHit = { model: string; cached_tokens: number; input_tokens: number; rate: number | null };

const FINDER = /^finder-work\//;

/**
 * Cache hit rate per model over the finder calls of one review. A model with no input has a null rate; a call that
 * names no model counts under "unknown". Sorted by input, largest first.
 */
export function finderCacheHits(sources: readonly { source: string; provider_usage?: readonly ProviderUsageDetail[] | null }[]): ModelCacheHit[] {
  const byModel = new Map<string, { cached: number; input: number }>();
  for (const source of sources) {
    if (!FINDER.test(source.source)) continue;
    for (const detail of source.provider_usage ?? []) {
      const model = detail.model ? (detail.provider ? `${detail.provider}/${detail.model}` : detail.model) : "unknown";
      const entry = byModel.get(model) ?? { cached: 0, input: 0 };
      entry.cached += detail.cache_read_tokens;
      entry.input += detail.input_tokens + detail.cache_write_tokens + detail.cache_read_tokens;
      byModel.set(model, entry);
    }
  }
  return [...byModel].map(([model, { cached, input }]) => ({ model, cached_tokens: cached, input_tokens: input, rate: input > 0 ? cached / input : null }))
    .sort((a, b) => b.input_tokens - a.input_tokens || a.model.localeCompare(b.model));
}
