import { expect, test } from "bun:test";
import { finderCacheHits } from "./cache-hit.ts";
import type { ProviderUsageDetail } from "./provider-costs.ts";

const call = (model: string | null, input: number, write: number, read: number) => ({
  family: "ant", provider: "anthropic-credits", model, response_id: null, occurred_at: null, outcome: "success", service_tier: null,
  input_tokens: input, cache_read_tokens: read, cache_write_tokens: write, output_tokens: 5, cost_usd: 0, cost_known: true,
  cost_basis: "token_estimate", subscription_tokens: 0, subscription_cost_usd: 0,
}) as ProviderUsageDetail;

test("finder cache hit rate is cache reads over uncached + cache write + cache read, per model", () => {
  const hits = finderCacheHits([
    { source: "finder-work/anthropic-credits%2Fclaude-haiku-5-5/p0~a.j1.a1.jsonl", provider_usage: [call("claude-haiku-5-5", 10, 60_000, 0)] },
    { source: "finder-work/anthropic-credits%2Fclaude-haiku-5-5/p0~b.j1.a1.jsonl", provider_usage: [call("claude-haiku-5-5", 10, 0, 59_980)] },
    { source: "finder-work/refuseless-flux%2Fglm/p0~a.j1.a1.jsonl", provider_usage: [call("glm-5.3-flash-abliterated", 0, 0, 0)] },
    { source: "finder-work/x/p0~a.j1.a1.jsonl", provider_usage: [call(null, 100, 0, 100)] },
    // Not a finder call: ignored.
    { source: "merge.1.j1.p1.a1.jsonl", provider_usage: [call("claude-haiku-5-5", 0, 0, 1_000_000)] },
  ]);
  expect(hits).toEqual([
    { model: "anthropic-credits/claude-haiku-5-5", cached_tokens: 59_980, input_tokens: 120_000, rate: 59_980 / 120_000 },
    { model: "unknown", cached_tokens: 100, input_tokens: 200, rate: 0.5 },
    { model: "anthropic-credits/glm-5.3-flash-abliterated", cached_tokens: 0, input_tokens: 0, rate: null },
  ]);
});
