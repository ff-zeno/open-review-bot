import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueStore } from "../queue/store.ts";
import { collectRunCost, type RunCostCollection } from "./run-cost.ts";
import { summarizeProviderCosts, type ProviderUsageDetail } from "./provider-costs.ts";

const roots: string[] = [];
const strays: QueueStore[] = [];
afterEach(async () => {
  for (const q of strays.splice(0)) q.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function workDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "provider-costs-"));
  roots.push(dir);
  return dir;
}

type Message = {
  provider: string;
  model?: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cttl?: { ephemeral5m?: number; ephemeral1h?: number };
  totalTokens?: number;
  contextTokens?: number;
  reasoningTokens?: number;
  cost?: number;
  estimated_cost?: number;
  serviceTier?: string;
  stopReason?: string;
  responseId?: string;
  timestamp?: string | number;
  orchestration?: { input?: number; output?: number; cacheRead?: number };
  extraUsage?: Record<string, unknown>;
};

/** One native `message_end` line, as OMP writes it. */
function line(opts: Message): string {
  const usage: Record<string, unknown> = {
    input: opts.input ?? 0,
    output: opts.output ?? 0,
    ...(opts.cacheRead === undefined ? {} : { cacheRead: opts.cacheRead }),
    ...(opts.cacheWrite === undefined ? {} : { cacheWrite: opts.cacheWrite }),
    ...(opts.cttl === undefined ? {} : { cttl: opts.cttl }),
    ...(opts.totalTokens === undefined ? {} : { totalTokens: opts.totalTokens }),
    ...(opts.contextTokens === undefined ? {} : { contextTokens: opts.contextTokens }),
    ...(opts.reasoningTokens === undefined ? {} : { reasoningTokens: opts.reasoningTokens }),
    ...(opts.cost === undefined ? {} : { cost: { total: opts.cost } }),
    ...(opts.estimated_cost === undefined ? {} : { estimated_cost: opts.estimated_cost }),
    ...(opts.orchestration === undefined ? {} : { orchestration: opts.orchestration }),
    ...(opts.extraUsage ?? {}),
  };
  return `${JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      provider: opts.provider,
      ...(opts.model === undefined ? {} : { model: opts.model }),
      ...(opts.responseId === undefined ? {} : { responseId: opts.responseId }),
      ...(opts.timestamp === undefined ? {} : { timestamp: opts.timestamp }),
      ...(opts.serviceTier === undefined ? {} : { serviceTier: opts.serviceTier }),
      stopReason: opts.stopReason ?? "stop",
      usage,
    },
  })}\n`;
}

async function put(dir: string, name: string, text: string): Promise<void> {
  const path = join(dir, name);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
}

function queued(at = "2026-11-06T10:00:00.000Z") {
  const q = new QueueStore(":memory:", 2, () => new Date(at));
  strays.push(q);
  const { job } = q.enqueue({ repo: "acme/example-service", pr: 7, head_sha: "aaaa1111bbbb2222", base_ref: "main" });
  q.claimNext();
  return { q, job };
}

async function record(q: QueueStore, jobId: string, dir: string, attempt = 1): Promise<RunCostCollection> {
  const found = await collectRunCost(dir);
  q.recordRunUsage(jobId, attempt, found);
  return found;
}

test("historical OpenCode Go usage rows still price: model families, catalog equivalents and counted fallbacks", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  const twin = "refuseless-flux/deepseek-v4.1-flash-fast";
  const marker = JSON.stringify({ type: "message_end", message: {
    role: "assistant", provider: "opencode-go", model: "deepseek-v4.1-flash", fallbackTo: twin,
  } });
  await put(dir, "finders/go.j1.a1.jsonl", [
    line({ provider: "opencode-go", model: "deepseek-v4.1-flash", input: 100, output: 10, cacheRead: 20, cost: 7 }),
    line({ provider: "opencode-go", model: "glm-5.3-flash", input: 100, output: 10, cacheRead: 20 }),
    `${marker}\n`,
    line({ provider: "refuseless-flux", model: "deepseek-v4.1-flash-fast", input: 100, output: 10, cacheRead: 20 }),
  ].join(""));
  const found = await record(q, job.id, dir);
  const details = found.sources[0]?.provider_usage;
  expect(details).toMatchObject([
    { family: "ds", cost_basis: "subscription", cost_usd: 0 },
    { family: "glm", cost_basis: "subscription", cost_usd: 0 },
    { family: "ds", outcome: "failed", fallback_to: twin, cost_usd: 0 },
    { family: "ds", cost_basis: "token_estimate" },
  ]);
  q.transition(job.id, "failed", "error");
  const summary = q.providerCostSummary(job.id)!;
  expect(summary.opencode_go).toMatchObject({ calls: 3, fallbacks: 1 });
  expect(summary.anthropic_subscription_used).toBe(false);
  expect(summary.ds.subscription_cost_usd).toBeCloseTo((100 * .15 + 10 * .6 + 20 * .003) / 1e6, 12);
  expect(summary.glm.subscription_cost_usd).toBeCloseTo((100 * .15 + 10 * .5 + 20 * .03) / 1e6, 12);
  expect(summary.ds.cost_usd).toBeCloseTo((100 * .01 + 10 * .08 + 20 * .002) / 1e6, 12);
});

const detailsOf = (source: { provider_usage?: ProviderUsageDetail[] | null }): ProviderUsageDetail[] => source.provider_usage ?? [];

// case: PCO-001
test("provider columns split DeepSeek, GLM and Anthropic API spend without following the reseller", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "finders/ds.j1.a1.jsonl", line({
    provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", input: 1000, output: 100, cost: 0.02, estimated_cost: 0.02,
  }));
  await put(dir, "finders/glm.j1.a1.jsonl", line({ provider: "openrouter-flux", model: "z-ai/glm-5.3-flash", input: 500, output: 50, cost: 0.05 }));
  await put(dir, "orchestrator.j1.a1.jsonl", line({ provider: "anthropic-credits", model: "claude-sonnet-5-5", input: 200, output: 20, cost: 0.30 }));
  await put(dir, "finders/sub.j1.a1.jsonl", line({ provider: "claude-code", model: "claude-opus-5-5", input: 48, output: 100, cacheRead: 5, cost: 7.21 }));
  // The classification stage prices its own call and carries no model evidence: it must stay out of DS/GLM/ANT.
  await put(dir, "triage.json", JSON.stringify({ shape: "focused", job_attempt: 1, cost_usd: 0.07 }));
  const found = await record(q, job.id, dir);
  expect(found.complete).toBe(true);
  q.transition(job.id, "failed", "error");
  const summary = q.providerCostSummary(job.id)!;
  expect(summary.ds).toMatchObject({ cost_usd: 0.02, cost_known: true, estimated: false, input_tokens: 1000, output_tokens: 100 });
  expect(summary.glm).toMatchObject({ cost_usd: 0.05, cost_known: true, estimated: true });
  expect(summary.ant).toMatchObject({ cost_usd: 0.30, cost_known: true, estimated: true, subscription_cost_usd: 7.21, subscription_tokens: 153 });
  expect(summary.other).toMatchObject({ cost_usd: 0.07, cost_known: true });
  expect(summary.unknown.cost_usd).toBe(0);
  expect(summary.anthropic_subscription_used).toBe(true);
});

// case: PCO-002
test("a reported charge wins over a token estimate and cache/reasoning are counted once", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "finders/ds.j1.a1.jsonl", line({
    provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
    input: 100_000, output: 1000, cacheRead: 400, reasoningTokens: 300, cost: 0.5, estimated_cost: 0.123456,
  }));
  await put(dir, "finders/haiku.j1.a1.jsonl", line({
    provider: "anthropic-credits", model: "claude-haiku-5-5", input: 1000, output: 100, cacheRead: 500, cacheWrite: 200, reasoningTokens: 40,
  }));
  const found = await record(q, job.id, dir);
  q.transition(job.id, "failed", "error");
  const summary = q.providerCostSummary(job.id)!;
  // Report wins outright: no estimate is added to or substituted for it.
  expect(summary.ds.cost_usd).toBeCloseTo(0.123456, 10);
  expect(summary.ds.estimated).toBe(false);
  // Haiku 5.5 pinned rates: 1000*0.10 + 500*0.01 + 200*0.125 + 100*0.50, all /1e6. Reasoning is inside output.
  expect(summary.ant.cost_usd).toBeCloseTo(0.00018, 10);
  expect(summary.ant).toMatchObject({ input_tokens: 1000, output_tokens: 100, cache_tokens: 700, estimated: true, cost_known: true });
  const haiku = found.sources.find(s => s.source === "finders/haiku.j1.a1.jsonl")!;
  expect(detailsOf(haiku)).toEqual([expect.objectContaining({ cost_basis: "token_estimate", cost_known: true, family: "ant", model: "claude-haiku-5-5" })]);
  const ds = found.sources.find(s => s.source === "finders/ds.j1.a1.jsonl")!;
  expect(detailsOf(ds)).toEqual([expect.objectContaining({ cost_basis: "provider_estimate", cost_usd: 0.123456 })]);
});

// case: PCO-002
test("Haiku long-prompt threshold is exactly over 100K prompt tokens, cache included, and corrects a flat native amount", async () => {
  const dir = await workDir();
  const exact = line({ provider: "anthropic-credits", model: "claude-haiku-5-5", input: 90_000, cacheRead: 10_000, output: 1000 });
  const over = line({ provider: "anthropic-credits", model: "claude-haiku-5-5", input: 90_000, cacheRead: 10_000, cacheWrite: 1, output: 1000 });
  const flat = line({ provider: "anthropic-credits", model: "claude-haiku-5-5", input: 90_000, cacheRead: 10_000, cacheWrite: 1, output: 1000, cost: 0.0096 });
  // A real native turn also reports non-billable counters and orchestration usage; they must not hide the correction.
  const native = line({
    provider: "anthropic-credits", model: "claude-haiku-5-5", input: 90_000, cacheRead: 10_000, cacheWrite: 1, output: 1000,
    cost: 0.0096, totalTokens: 100_001, contextTokens: 200_000, reasoningTokens: 300, orchestration: { input: 1 },
  });
  await put(dir, "finders/exact.j1.a1.jsonl", exact);
  await put(dir, "finders/over.j1.a1.jsonl", over);
  await put(dir, "finders/flat.j1.a1.jsonl", flat);
  await put(dir, "finders/native.j1.a1.jsonl", native);
  const found = await collectRunCost(dir);
  const costOf = (name: string) => detailsOf(found.sources.find(s => s.source === name)!)[0]!.cost_usd;
  // 100000 prompt tokens: standard rates.
  expect(costOf("finders/exact.j1.a1.jsonl")).toBeCloseTo((90_000 * 0.10 + 10_000 * 0.01 + 1000 * 0.50) / 1e6, 10);
  // 100001 prompt tokens, cache read and write included: all rates 5x.
  const longPrompt = (90_000 * 0.10 + 10_000 * 0.01 + 1 * 0.125 + 1000 * 0.50) / 1e6 * 5;
  expect(costOf("finders/over.j1.a1.jsonl")).toBeCloseTo(longPrompt, 10);
  // A flat native amount is not multiplied; the documented total is re-derived from raw usage.
  expect(costOf("finders/flat.j1.a1.jsonl")).toBeCloseTo(longPrompt, 10);
  expect(detailsOf(found.sources.find(s => s.source === "finders/flat.j1.a1.jsonl")!)[0]!.cost_known).toBe(true);
  // totalTokens/contextTokens/reasoningTokens are counters, not extra billable categories, so the correction still runs.
  const nativeLong = (90_001 * 0.10 + 10_000 * 0.01 + 1 * 0.125 + 1000 * 0.50) / 1e6 * 5;
  expect(costOf("finders/native.j1.a1.jsonl")).toBeCloseTo(nativeLong, 10);
});

// case: PCO-002
test("orchestration tokens join the prompt threshold and monetary buckets without double counting output", async () => {
  const dir = await workDir();
  await put(dir, "finders/orch.j1.a1.jsonl", line({
    provider: "anthropic-credits", model: "claude-haiku-5-5",
    input: 80_000, cacheRead: 10_000, output: 100,
    orchestration: { input: 10_000, cacheRead: 1, output: 50 },
  }));
  const found = await collectRunCost(dir);
  const detail = detailsOf(found.sources[0]!)[0]!;
  // prompt = 80000 + 10000 + 10000 + 1 = 100001 -> 5x on every rate including the orchestration buckets.
  const expected = (90_000 * 0.10 + 10_001 * 0.01 + 150 * 0.50) / 1e6 * 5;
  expect(detail.cost_usd).toBeCloseTo(expected, 10);
  expect(detail).toMatchObject({ input_tokens: 90_000, cache_read_tokens: 10_001, output_tokens: 150 });
});

// case: PCO-002
test("1-hour cache writes use the documented 2x-input rate while 5-minute writes stay at 1.25x", async () => {
  const dir = await workDir();
  await put(dir, "finders/ttl.j1.a1.jsonl", line({
    provider: "anthropic-credits", model: "claude-haiku-5-5", input: 1000, output: 10, cacheWrite: 300, cttl: { ephemeral5m: 200, ephemeral1h: 100 },
  }));
  const found = await collectRunCost(dir);
  const detail = detailsOf(found.sources[0]!)[0]!;
  // 200 tokens at 0.125 and 100 tokens at 0.20, plus input/output at standard rates.
  const expected = (1000 * 0.10 + 200 * 0.125 + 100 * 0.20 + 10 * 0.50) / 1e6;
  expect(detail.cost_usd).toBeCloseTo(expected, 10);
  expect(detail).toMatchObject({ cache_write_tokens: 300, cost_basis: "token_estimate" });
});

// case: PCO-002
test("OpenScale DeepSeek is metered DS spend at OpenScale rates while DeepInfra history keeps its own rate", async () => {
  const dir = await workDir();
  const tokens = { input: 1000, output: 100, cacheRead: 4000 };
  await put(dir, "finders/openscale.j1.a1.jsonl", line({ provider: "openscale-flux", model: "deepseek/deepseek-v4.1-flash-1017", ...tokens }));
  await put(dir, "finders/deepinfra.j1.a1.jsonl", line({ provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", ...tokens }));
  const found = await collectRunCost(dir);
  const detail = (name: string) => detailsOf(found.sources.find(s => s.source === `finders/${name}.j1.a1.jsonl`)!)[0]!;
  expect(detail("openscale")).toMatchObject({ family: "ds", cost_known: true, cost_basis: "token_estimate" });
  expect(detail("openscale").cost_usd).toBeCloseTo((1000 * 0.06 + 4000 * 0.003 + 100 * 0.24) / 1e6, 12);
  expect(detail("deepinfra").cost_usd).toBeCloseTo((1000 * 0.098 + 4000 * 0.00294 + 100 * 0.294) / 1e6, 12);
  expect(summarizeProviderCosts(found.sources, true).ds).toMatchObject({ cost_known: true, cost_usd: expect.any(Number) });
});

// case: PCO-002
test("token-only fallback prices every metered review model from primary/profile rates", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "finders/ds.j1.a1.jsonl", line({
    provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", input: 1000, output: 100, cacheRead: 200, cacheWrite: 10,
  }));
  await put(dir, "finders/glm.j1.a1.jsonl", line({
    provider: "openrouter-flux", model: "z-ai/glm-5.3-flash", input: 2000, output: 200, cacheRead: 300, cacheWrite: 10,
  }));
  await put(dir, "finders/haiku.j1.a1.jsonl", line({
    provider: "anthropic-credits", model: "claude-haiku-5-5", input: 1000, output: 100, cacheRead: 200,
    cacheWrite: 300, cttl: { ephemeral5m: 200, ephemeral1h: 100 },
  }));
  await put(dir, "finders/sonnet.j1.a1.jsonl", line({
    provider: "anthropic-credits", model: "claude-sonnet-5-5", input: 2000, output: 200, cacheRead: 400,
    cacheWrite: 300, cttl: { ephemeral5m: 200, ephemeral1h: 100 },
  }));
  await put(dir, "finders/opus.j1.a1.jsonl", line({
    provider: "anthropic-credits", model: "claude-opus-5-5", input: 3000, output: 300, cacheRead: 500,
    cacheWrite: 300, cttl: { ephemeral5m: 200, ephemeral1h: 100 },
  }));
  const found = await collectRunCost(dir);
  const detail = (name: string) => detailsOf(found.sources.find(s => s.source === name)!)[0]!;
  // DeepSeek V4.1 Flash native rates; cache writes are not billed.
  expect(detail("finders/ds.j1.a1.jsonl").cost_usd).toBeCloseTo(
    (1000 * 0.098 + 100 * 0.294 + 200 * 0.00294) / 1e6, 12,
  );
  // GLM 5.3 Flash profile rates; cache writes are not billed.
  expect(detail("finders/glm.j1.a1.jsonl").cost_usd).toBeCloseTo(
    (2000 * 0.0353 + 200 * 0.184 + 300 * 0.0343) / 1e6, 12,
  );
  // Anthropic API credits: profile rates, 1-hour writes at their own 2x-input catalog rate.
  expect(detail("finders/haiku.j1.a1.jsonl").cost_usd).toBeCloseTo(
    (1000 * 0.10 + 100 * 0.50 + 200 * 0.01 + 200 * 0.125 + 100 * 0.20) / 1e6, 12,
  );
  expect(detail("finders/sonnet.j1.a1.jsonl").cost_usd).toBeCloseTo(
    (2000 * 2.00 + 200 * 10.00 + 400 * 0.10 + 200 * 2.50 + 100 * 4.00) / 1e6, 12,
  );
  expect(detail("finders/opus.j1.a1.jsonl").cost_usd).toBeCloseTo(
    (3000 * 4.00 + 300 * 20.00 + 500 * 0.20 + 200 * 5.00 + 100 * 8.00) / 1e6, 12,
  );
  await record(q, job.id, dir);
  q.transition(job.id, "failed", "error");
  const summary = q.providerCostSummary(job.id)!;
  expect(summary.ds).toMatchObject({ cost_known: true, estimated: true, input_tokens: 1000, output_tokens: 100 });
  expect(summary.glm).toMatchObject({ cost_known: true, estimated: true, input_tokens: 2000, output_tokens: 200 });
  expect(summary.ant.cost_usd).toBeCloseTo(
    (1000 * 0.10 + 100 * 0.50 + 200 * 0.01 + 200 * 0.125 + 100 * 0.20
      + 2000 * 2.00 + 200 * 10.00 + 400 * 0.10 + 200 * 2.50 + 100 * 4.00
      + 3000 * 4.00 + 300 * 20.00 + 500 * 0.20 + 200 * 5.00 + 100 * 8.00) / 1e6, 12,
  );
  expect(summary.ant).toMatchObject({ cost_known: true, estimated: true, input_tokens: 6000, output_tokens: 600 });
});

// case: PCO-002
test("a nonstandard Anthropic tier without a native amount stays unpriced", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "finders/opus-fast.j1.a1.jsonl", line({
    provider: "anthropic-credits", model: "claude-opus-5-5", input: 3000, output: 300, cacheRead: 500, serviceTier: "fast",
  }));
  await record(q, job.id, dir);
  q.transition(job.id, "failed", "error");
  const summary = q.providerCostSummary(job.id)!;
  expect(summary.ant).toMatchObject({ cost_usd: 0, cost_known: false, estimated: false });
  expect(summary.anthropic_subscription_used).toBe(false);
});

// case: PCO-002
test("unhandled billable extras with a positive native amount keep the native charge", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "finders/haiku-rich.j1.a1.jsonl", line({
    provider: "anthropic-credits", model: "claude-haiku-5-5", input: 1000, output: 100, cost: 0.05,
    extraUsage: { server_tool_use: { web_search_requests: 2 } },
  }));
  await record(q, job.id, dir);
  q.transition(job.id, "failed", "error");
  const summary = q.providerCostSummary(job.id)!;
  expect(summary.ant).toMatchObject({ cost_usd: 0.05, cost_known: true, estimated: true });
  expect(summary.unknown.cost_usd).toBe(0);
});

// case: PCO-006
test("non-Anthropic subscriptions keep an API-equivalent in other with zero cash", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "finders/codex.j1.a1.jsonl", line({
    provider: "openai-codex", model: "gpt-6", input: 1000, output: 100, cost: 0.42,
  }));
  await put(dir, "finders/google.j1.a1.jsonl", line({
    provider: "google-antigravity", model: "gemini-3", input: 2000, output: 200, cost: 0.33,
  }));
  await put(dir, "finders/xai.j1.a1.jsonl", line({
    provider: "xai-oauth", model: "grok-4", input: 3000, output: 300, cost: 0.21,
  }));
  await record(q, job.id, dir);
  q.transition(job.id, "failed", "error");
  const summary = q.providerCostSummary(job.id)!;
  // API-rate equivalent is retained for budget comparison, but none of it is cash and it is not Anthropic usage.
  expect(summary.other).toMatchObject({
    cost_usd: 0, cost_known: true, subscription_cost_usd: 0.96, subscription_tokens: 6600,
  });
  expect(summary.ant).toMatchObject({ cost_usd: 0, subscription_tokens: 0, subscription_cost_usd: 0 });
  expect(summary.anthropic_subscription_used).toBe(false);
});

// case: PCO-003
test("missing historical accounting stays null, partial coverage keeps known money but is not a complete total", async () => {
  const historical = queued();
  historical.q.transition(historical.job.id, "failed", "error");
  expect(historical.q.providerCostSummary(historical.job.id)).toBeNull();

  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "finders/ds.j1.a1.jsonl", line({
    provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", input: 10, output: 1, cost: 0.02, estimated_cost: 0.02,
  }));
  await put(dir, "finders/unpriced.j1.a1.jsonl", line({ provider: "openrouter-flux", input: 50, output: 5 }));
  const found = await collectRunCost(dir);
  // Simulate an attempt whose remaining evidence could not be read: record the rows but do not mark coverage complete.
  q.recordRunUsage(job.id, 1, { sources: found.sources, complete: false });
  q.transition(job.id, "failed", "error");
  const partial = q.providerCostSummary(job.id)!;
  expect(partial.ds.cost_usd).toBeCloseTo(0.02, 10);
  expect(partial.ds.cost_known).toBe(false); // known subtotal is explicitly not a complete total
  expect(partial.unknown.cost_known).toBe(false); // unpriced spend is not zero-as-known
  expect(partial.anthropic_subscription_used).toBeNull();

  const empty = queued();
  empty.q.recordRunUsage(empty.job.id, 1, { sources: [], complete: true });
  empty.q.transition(empty.job.id, "failed", "error");
  const zero = empty.q.providerCostSummary(empty.job.id)!;
  expect(zero).toMatchObject({
    ds: { cost_usd: 0, cost_known: true, estimated: false },
    glm: { cost_usd: 0, cost_known: true },
    ant: { cost_usd: 0, cost_known: true },
    anthropic_subscription_used: false,
  });
});

// case: PCO-003
test("a legacy zero row with unknown cost basis stays an unpriced consumer-visible unknown", () => {
  const summary = summarizeProviderCosts([{
    source: "legacy-zero.j1.a1.jsonl", cost_usd: 0, cost_known: false, input_tokens: 0, output_tokens: 0, cache_tokens: 0,
  }], true);
  expect(summary.unknown).toMatchObject({ cost_usd: 0, cost_known: false, estimated: false });
  expect([summary.ds.cost_known, summary.glm.cost_known, summary.ant.cost_known]).toEqual([false, false, false]);
  expect(summary.anthropic_subscription_used).toBeNull();
});

// case: PCO-002
test("native positive amount with unhandled paid extras wins over a long-prompt re-derivation", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "finders/haiku-rich-long.j1.a1.jsonl", line({
    provider: "anthropic-credits", model: "claude-haiku-5-5", input: 120_000, output: 1000, cost: 0.20,
    extraUsage: { server_tool_use: { web_search_requests: 3 } },
  }));
  await record(q, job.id, dir);
  q.transition(job.id, "failed", "error");
  const summary = q.providerCostSummary(job.id)!;
  // A local 5x re-derivation would drop the unknown server-tool charge; the native total is the only complete amount.
  expect(summary.ant.cost_usd).toBeCloseTo(0.20, 10);
  expect(summary.ant.cost_known).toBe(true);
});

// case: PCO-002
test("total-token evidence is not lost when only one cache or output category is present", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "finders/write-only.j1.a1.jsonl", line({
    provider: "anthropic-credits", model: "claude-haiku-5-5", cacheWrite: 100,
  }));
  await put(dir, "finders/read-only.j1.a1.jsonl", line({
    provider: "anthropic-credits", model: "claude-haiku-5-5", cacheRead: 100,
  }));
  await put(dir, "finders/output-only.j1.a1.jsonl", line({
    provider: "anthropic-credits", model: "claude-haiku-5-5", output: 100,
  }));
  const found = await collectRunCost(dir);
  const costOf = (name: string) => detailsOf(found.sources.find(s => s.source === name)!)[0]!;
  expect(costOf("finders/write-only.j1.a1.jsonl").cost_usd).toBeCloseTo(100 * 0.125 / 1e6, 12);
  expect(costOf("finders/read-only.j1.a1.jsonl").cost_usd).toBeCloseTo(100 * 0.01 / 1e6, 12);
  expect(costOf("finders/output-only.j1.a1.jsonl").cost_usd).toBeCloseTo(100 * 0.50 / 1e6, 12);
  expect(found.sources.flatMap(s => detailsOf(s)).every(detail => detail.cost_known)).toBe(true);
});

// case: PCO-002
test("an explicit native zero with tokens still gets a token estimate, while an unpriced id stays unknown", async () => {
  const pricedDir = await workDir();
  const priced = queued();
  await put(pricedDir, "finders/glm-zero.j1.a1.jsonl", line({
    provider: "openrouter-flux", model: "z-ai/glm-5.3-flash", input: 1000, output: 100, cost: 0,
  }));
  await record(priced.q, priced.job.id, pricedDir);
  priced.q.transition(priced.job.id, "failed", "error");
  const known = priced.q.providerCostSummary(priced.job.id)!;
  expect(known.glm.cost_usd).toBeCloseTo((1000 * 0.0353 + 100 * 0.184) / 1e6, 12);
  expect(known.glm.cost_known).toBe(true);

  const unknownDir = await workDir();
  const unknown = queued();
  await put(unknownDir, "finders/glm-unknown-zero.j1.a1.jsonl", line({
    provider: "openrouter-flux", model: "z-ai/glm-9-experimental", input: 1000, output: 100, cost: 0,
  }));
  await record(unknown.q, unknown.job.id, unknownDir);
  unknown.q.transition(unknown.job.id, "failed", "error");
  const unpriced = unknown.q.providerCostSummary(unknown.job.id)!;
  expect(unpriced.glm).toMatchObject({ cost_usd: 0, cost_known: false, estimated: false });
});

// case: PCO-003
test("unattributed positive or unpriced spend keeps named provider zeros from looking known", () => {
  const legacy = summarizeProviderCosts([{
    source: "plain.j1.a1.jsonl", cost_usd: 12, cost_known: true, input_tokens: 0, output_tokens: 0, cache_tokens: 0,
  }], true);
  expect(legacy.unknown).toMatchObject({ cost_usd: 12, cost_known: true });
  // A complete ledger whose 12 USD has no family evidence must not render DS/GLM/ANT as three known zeroes.
  expect([legacy.ds.cost_known, legacy.glm.cost_known, legacy.ant.cost_known]).toEqual([false, false, false]);
  const unpriced = summarizeProviderCosts([{
    source: "finder.j1.a1.jsonl", cost_usd: 0, cost_known: false,
    provider_usage: [{
      family: "unknown", provider: "openrouter-flux", model: null, response_id: null, occurred_at: null, outcome: "success",
      service_tier: null, input_tokens: 50, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 5,
      cost_usd: 0, cost_known: false, cost_basis: "unpriced", subscription_tokens: 0, subscription_cost_usd: 0,
    }],
  }], true);
  expect(unpriced.ds.cost_known).toBe(false);
  expect(unpriced.glm.cost_known).toBe(false);
  expect(unpriced.ant.cost_known).toBe(false);
  // A known non-target (direct classification) amount in `other` does not contaminate the three columns.
  const classified = summarizeProviderCosts([{
    source: "triage.json", cost_usd: 0.07, cost_known: true,
    provider_usage: [{
      family: "other", provider: "direct-api", model: null, response_id: null, occurred_at: null, outcome: "unknown",
      service_tier: null, input_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 1,
      cost_usd: 0.07, cost_known: true, cost_basis: "token_estimate", subscription_tokens: 0, subscription_cost_usd: 0,
    }],
  }], true);
  expect(classified.other.cost_usd).toBeCloseTo(0.07, 10);
  expect([classified.ds.cost_known, classified.glm.cost_known, classified.ant.cost_known]).toEqual([true, true, true]);
});

// case: PCO-003
test("an empty or usage-less failed call is unknown cost, not a known zero", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "finders/glm-empty.j1.a1.jsonl", line({
    provider: "openrouter-flux", model: "z-ai/glm-5.3-flash", stopReason: "error",
  }));
  await put(dir, "finders/glm-absent.j1.a1.jsonl", `${JSON.stringify({
    type: "message_end",
    message: { role: "assistant", provider: "openrouter-flux", model: "z-ai/glm-5.3-flash", stopReason: "error" },
  })}\n`);
  const found = await collectRunCost(dir);
  // Both calls have a known model but no token or native amount: no rate may invent a free call.
  expect(found.sources.map(source => detailsOf(source)[0]!.cost_basis)).toEqual(["unpriced", "unpriced"]);
  await record(q, job.id, dir);
  q.transition(job.id, "failed", "error");
  const summary = q.providerCostSummary(job.id)!;
  expect(summary.glm).toMatchObject({ cost_usd: 0, cost_known: false, estimated: false });
});

// case: PCO-005
test("an empty GLM turn does not zero a known earlier GLM charge, and an explicit native rejection stays known zero", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "finders/glm-paid.j1.a1.jsonl", line({
    provider: "openrouter-flux", model: "z-ai/glm-5.3-flash", input: 1000, output: 100, cost: 0.11,
  }));
  await put(dir, "finders/glm-empty.j1.a1.jsonl", line({
    provider: "openrouter-flux", model: "z-ai/glm-5.3-flash", stopReason: "error",
  }));
  await put(dir, "finders/ds-reject.j1.a1.jsonl", line({
    provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", cost: 0, stopReason: "error",
  }));
  await record(q, job.id, dir);
  q.transition(job.id, "failed", "error");
  const summary = q.providerCostSummary(job.id)!;
  expect(summary.glm.cost_usd).toBeCloseTo(0.11, 10);
  expect(summary.glm.cost_known).toBe(false); // retained cash plus an unknown call is not a complete GLM total
  expect(summary.ds.cost_usd).toBe(0);
  expect(summary.ds.cost_known).toBe(true); // an explicit native cost.total:0 rejection is genuinely zero
});

// case: PCO-001
test("unattributed tokens keep the Anthropic subscription flag unknown rather than false", () => {
  const summary = summarizeProviderCosts([{
    source: "orchestrator.j1.a1.jsonl", cost_usd: 0, cost_known: true, input_tokens: 5000, output_tokens: 100, cache_tokens: 0,
  }], true);
  expect(summary.unknown).toMatchObject({ input_tokens: 5000, output_tokens: 100, cost_usd: 0, cost_known: true });
  expect(summary.anthropic_subscription_used).toBeNull();
  // Only a complete ledger with no ambiguity can assert that the subscription was not used.
  expect(summarizeProviderCosts([], true).anthropic_subscription_used).toBe(false);
});

// case: PCO-003
// case: PCO-006
test("legacy Anthropic labels alone cannot tick the subscription flag", () => {
  const legacy = (over: Partial<{ source: string; model: string | null; cost_usd: number; cost_known: boolean; input_tokens: number; output_tokens: number; cache_tokens: number; provider_usage: ProviderUsageDetail[] | null }> = {}) => ({
    source: "finder-work/claude-code%2Fclaude-haiku-5-5/p0~correctness.j1.a1.jsonl",
    cost_usd: 0, cost_known: true, input_tokens: 0, output_tokens: 0, cache_tokens: 0, ...over,
  });
  const tokens = summarizeProviderCosts([legacy({ input_tokens: 100, output_tokens: 10 })], true);
  expect(tokens.ant).toMatchObject({ input_tokens: 100, output_tokens: 10, cost_usd: 0, subscription_tokens: 110 });
  expect(tokens.anthropic_subscription_used).toBe(true);

  const outputOnly = summarizeProviderCosts([legacy({ output_tokens: 10 })], true);
  expect(outputOnly.anthropic_subscription_used).toBe(true);

  const cacheOnly = summarizeProviderCosts([legacy({ cache_tokens: 10 })], true);
  expect(cacheOnly.anthropic_subscription_used).toBe(true);

  // A bare Anthropic label (no provider named by source or model) still proves nothing.
  const bare = summarizeProviderCosts([legacy({ source: "mystery.j1.a1.jsonl", input_tokens: 100 })], true);
  expect(bare.anthropic_subscription_used).toBeNull();

  const nonAnthropic = summarizeProviderCosts([legacy({
    source: "finder-work/openai-codex%2Fgpt-6/p0~correctness.j1.a1.jsonl", model: "openai-codex/gpt-6", input_tokens: 100,
  })], true);
  expect(nonAnthropic.ant).toMatchObject({ cost_usd: 0, cost_known: true });
  expect(nonAnthropic.anthropic_subscription_used).toBe(false);

  const cost = summarizeProviderCosts([legacy({ cost_usd: 0.25 })], true);
  expect(cost.ant.cost_usd).toBe(0); // the existing legacy bucket total is preserved
  expect(cost.ant.cost_known).toBe(false);
  expect(cost.anthropic_subscription_used).toBeNull();

  const unpriced = summarizeProviderCosts([legacy({ input_tokens: 10, cost_known: false })], true);
  expect(unpriced.anthropic_subscription_used).toBe(true);

  const zero = summarizeProviderCosts([legacy()], true);
  expect(zero.anthropic_subscription_used).toBe(false);
  expect(zero.ant.cost_known).toBe(true);

  const malformed = summarizeProviderCosts([legacy({ input_tokens: 100, provider_usage: [null as never, { family: 7 } as never] })], true);
  expect(malformed.anthropic_subscription_used).toBe(true); // falls back to the explicit claude-code/ legacy row
});

// case: PCO-003
// case: PCO-006
// case: PCO-007
test("a partial legacy metered row keeps its amount and estimate basis", () => {
  const summary = summarizeProviderCosts([{
    source: "finder-work/deepinfra-flux%2Fdeepseek-ai%2FDeepSeek-V4.1-Flash-1017/call.j1.a1.jsonl",
    cost_usd: 0.25, cost_known: false, input_tokens: 0, output_tokens: 0, cache_tokens: 0,
  }], true);
  expect(summary.ds).toMatchObject({ cost_usd: 0.25, cost_known: false, estimated: true });
  expect(summary.anthropic_subscription_used).toBe(false);
});

// case: PCO-006
test("legacy run_usage cannot tick Sub while observed API and subscription controls still decide it", async () => {
  const legacyJob = queued();
  legacyJob.q.recordRunUsage(legacyJob.job.id, 1, {
    sources: [{
      source: "finder-work/claude-code%2Fclaude-haiku-5-5/p0~correctness.j1.a1.jsonl",
      invocation: "finder-work/claude-code%2Fclaude-haiku-5-5/p0~correctness.j1.a1.jsonl",
      attempt: 1, cost_usd: 0, cost_known: true, input_tokens: 100, output_tokens: 10, cache_tokens: 0,
    }],
    complete: true,
  });
  legacyJob.q.transition(legacyJob.job.id, "failed", "error");
  const legacy = legacyJob.q.providerCostSummary(legacyJob.job.id)!;
  expect(legacy.ant).toMatchObject({ input_tokens: 100, output_tokens: 10, cost_usd: 0, subscription_tokens: 110 });
  expect(legacy.anthropic_subscription_used).toBe(true);

  const apiDir = await workDir();
  const apiJob = queued();
  await put(apiDir, "finders/api.j1.a1.jsonl", line({ provider: "anthropic-credits", model: "claude-haiku-5-5", input: 10, output: 1, cost: 0.01 }));
  await record(apiJob.q, apiJob.job.id, apiDir);
  apiJob.q.transition(apiJob.job.id, "failed", "error");
  expect(apiJob.q.providerCostSummary(apiJob.job.id)!.anthropic_subscription_used).toBe(false);

  const subDir = await workDir();
  const subJob = queued();
  await put(subDir, "finders/sub.j1.a1.jsonl", line({ provider: "claude-code", model: "claude-haiku-5-5", input: 10, output: 1 }));
  await record(subJob.q, subJob.job.id, subDir);
  subJob.q.transition(subJob.job.id, "failed", "error");
  expect(subJob.q.providerCostSummary(subJob.job.id)!.anthropic_subscription_used).toBe(true);
});

// case: PCO-006
test("subscription observation needs only tokens or only an API-equivalent amount", async () => {
  const tokensDir = await workDir();
  const tokensJob = queued();
  await put(tokensDir, "finders/sub-tokens.j1.a1.jsonl", line({
    provider: "claude-code", model: "claude-future-9", input: 7, output: 2,
  }));
  await record(tokensJob.q, tokensJob.job.id, tokensDir);
  tokensJob.q.transition(tokensJob.job.id, "failed", "error");
  const tokensOnly = tokensJob.q.providerCostSummary(tokensJob.job.id)!;
  expect(tokensOnly.ant).toMatchObject({ subscription_tokens: 9, subscription_cost_usd: 0 });
  expect(tokensOnly.anthropic_subscription_used).toBe(true);

  const costDir = await workDir();
  const costJob = queued();
  await put(costDir, "finders/sub-cost.j1.a1.jsonl", line({
    provider: "claude-code", model: "claude-haiku-5-5", cost: 0.5,
  }));
  await record(costJob.q, costJob.job.id, costDir);
  costJob.q.transition(costJob.job.id, "failed", "error");
  const costOnly = costJob.q.providerCostSummary(costJob.job.id)!;
  expect(costOnly.ant).toMatchObject({ subscription_tokens: 0, subscription_cost_usd: 0.5 });
  expect(costOnly.anthropic_subscription_used).toBe(true);
});

// case: PCO-006
test("known subscription models use API rates only when standard, and never invent a nonstandard tier price", async () => {
  const standardDir = await workDir();
  const standard = queued();
  await put(standardDir, "finders/sub-standard.j1.a1.jsonl", line({
    provider: "claude-code", model: "claude-haiku-5-5", input: 1000, output: 100,
  }));
  await record(standard.q, standard.job.id, standardDir);
  standard.q.transition(standard.job.id, "failed", "error");
  const apiEquivalent = standard.q.providerCostSummary(standard.job.id)!;
  expect(apiEquivalent.ant.subscription_cost_usd).toBeCloseTo((1000 * 0.10 + 100 * 0.50) / 1e6, 12);
  expect(apiEquivalent.anthropic_subscription_used).toBe(true);

  const fastDir = await workDir();
  const fast = queued();
  await put(fastDir, "finders/sub-fast.j1.a1.jsonl", line({
    provider: "claude-code", model: "claude-opus-5-5", input: 1000, output: 100, serviceTier: "fast",
  }));
  await record(fast.q, fast.job.id, fastDir);
  fast.q.transition(fast.job.id, "failed", "error");
  const fastSummary = fast.q.providerCostSummary(fast.job.id)!;
  expect(fastSummary.ant).toMatchObject({ subscription_cost_usd: 0, subscription_tokens: 1100 });
  expect(fastSummary.anthropic_subscription_used).toBe(true);
});

// case: PCO-003
test("unknown token categories independently keep the subscription flag unknown", () => {
  const row = (tokens: Partial<{ input_tokens: number; output_tokens: number; cache_tokens: number }>, cost = 0) => ({
    source: "legacy.j1.a1.jsonl", cost_usd: cost, cost_known: true, input_tokens: 0, output_tokens: 0, cache_tokens: 0,
    ...tokens,
  });
  expect(summarizeProviderCosts([row({ input_tokens: 5000 })], true).anthropic_subscription_used).toBeNull();
  expect(summarizeProviderCosts([row({ output_tokens: 5000 })], true).anthropic_subscription_used).toBeNull();
  expect(summarizeProviderCosts([row({ cache_tokens: 5000 })], true).anthropic_subscription_used).toBeNull();
  expect(summarizeProviderCosts([row({ input_tokens: 5, output_tokens: 5 })], true).anthropic_subscription_used).toBeNull();
  expect(summarizeProviderCosts([{
    ...row({}), cost_usd: 0, cost_known: true,
    provider_usage: [{
      family: "unknown", provider: "", model: null, response_id: null, occurred_at: null, outcome: "unknown",
      service_tier: null, input_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0,
      cost_usd: 0, cost_known: true, cost_basis: "token_estimate", subscription_tokens: 5, subscription_cost_usd: 0,
    }],
  }], true).anthropic_subscription_used).toBeNull();
  expect(summarizeProviderCosts([row({}, 0.25)], true).anthropic_subscription_used).toBeNull();
  expect(summarizeProviderCosts([], true).anthropic_subscription_used).toBe(false);
  expect(summarizeProviderCosts([]).anthropic_subscription_used).toBe(false); // default coverage is complete
});

// case: PCO-003
test("incomplete evidence with no unknown usage still cannot assert the subscription was unused", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  return (async () => {
    await put(dir, "finders/ds.j1.a1.jsonl", line({
      provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", input: 10, output: 1, cost: 0.01, estimated_cost: 0.01,
    }));
    const found = await collectRunCost(dir);
    q.recordRunUsage(job.id, 1, { sources: found.sources, complete: false });
    q.transition(job.id, "failed", "error");
    const summary = q.providerCostSummary(job.id)!;
    expect(summary.anthropic_subscription_used).toBeNull();
    expect(summary.ds.cost_known).toBe(false);
  })();
});

// case: PCO-003
test("legacy rows attribute only explicit models/sources, clamp invalid numbers, and fall back past malformed details", () => {
  const summary = summarizeProviderCosts([
    { source: "plain.j1.a1.jsonl", model: "deepseek-ai/DeepSeek-V9-Next", cost_usd: 12, cost_known: true, input_tokens: 10, output_tokens: 1, cache_tokens: 0 },
    { source: "finder-work/openrouter-flux%2Fz-ai%2Fglm-9-experimental/call.j1.a1.jsonl", cost_usd: 0, cost_known: true, input_tokens: 10, output_tokens: 1, cache_tokens: 5 },
    { source: "runs/triage.json", cost_usd: 0.07, cost_known: true, input_tokens: 0, output_tokens: 0, cache_tokens: 0 },
    { source: "vendor.j1.a1.jsonl", model: "mystery/gpt-6", cost_usd: 0.03, cost_known: true, input_tokens: 0, output_tokens: 0, cache_tokens: 0 },
    { source: "finder-work/claude-code%2Fclaude-opus-5-5/call.j1.a1.jsonl", cost_usd: 0.5, cost_known: true, input_tokens: 10, output_tokens: 1, cache_tokens: 5 },
    { source: "bad.j1.a1.jsonl", cost_usd: 0.02, cost_known: true, input_tokens: 0, output_tokens: 0, cache_tokens: 0, provider_usage: [null as never, { family: 7 } as never] },
    { source: "negative.j1.a1.jsonl", cost_usd: -5, cost_known: true, input_tokens: -10, output_tokens: -2, cache_tokens: -1 },
  ], true);
  // The malformed-detail row retains unattributed spend, so every target subtotal is partial.
  expect(summary.ds).toMatchObject({ cost_usd: 12, cost_known: false, input_tokens: 10, output_tokens: 1 });
  expect(summary.glm).toMatchObject({ cost_usd: 0, cost_known: false, input_tokens: 10, output_tokens: 1, cache_tokens: 5 });
  expect(summary.other).toMatchObject({ cost_usd: 0.10, cost_known: true });
  expect(summary.ds.estimated).toBe(true);
  expect(summary.glm.estimated).toBe(true);
  // The explicit claude-code/ finder row is subscription use: its tokens count and the flag is decided.
  expect(summary.ant).toMatchObject({ cost_usd: 0, input_tokens: 10, output_tokens: 1, cache_tokens: 5, subscription_tokens: 16, subscription_cost_usd: 0 });
  expect(summary.anthropic_subscription_used).toBe(true);
  expect(summary.unknown.cost_usd).toBeCloseTo(0.02, 10); // malformed details fall back to the legacy row
  expect(summary.unknown.input_tokens).toBe(0);
  expect(summary.unknown.output_tokens).toBe(0);
  expect(summary.unknown.cache_tokens).toBe(0);
});

// case: PCO-003
test("unpriced DeepSeek/GLM ids are unknown, while their native charges are still preserved", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "finders/ds-other.j1.a1.jsonl", line({
    provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V9-Next", input: 1000, output: 100,
  }));
  await put(dir, "finders/ds-native.j1.a1.jsonl", line({
    provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V9-Next", input: 1000, output: 100, cost: 0.07,
  }));
  await put(dir, "finders/glm-other.j1.a1.jsonl", line({
    provider: "openrouter-flux", model: "z-ai/glm-9-experimental", input: 1000, output: 100,
  }));
  await put(dir, "finders/glm-native.j1.a1.jsonl", line({
    provider: "openrouter-flux", model: "z-ai/glm-9-experimental", input: 1000, output: 100, cost: 0.09,
  }));
  await record(q, job.id, dir);
  q.transition(job.id, "failed", "error");
  const summary = q.providerCostSummary(job.id)!;
  // No pinned rate exists for these ids: token-only calls are not priced, but an actual native charge survives.
  expect(summary.ds.cost_usd).toBeCloseTo(0.07, 10);
  expect(summary.ds.cost_known).toBe(false);
  expect(summary.glm.cost_usd).toBeCloseTo(0.09, 10);
  expect(summary.glm.cost_known).toBe(false);
});

// case: PCO-004
test("DeepSeek failed, rejected and fallback attempts keep each real charge once with route and outcome evidence", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "finders/flex.j1.a1.jsonl", line({
    provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", input: 100, output: 1, cost: 0.001, estimated_cost: 0.001,
    serviceTier: "flex", stopReason: "error",
  }));
  // Capacity rejection: an explicit no-charge observation, never an invented amount.
  await put(dir, "finders/capacity.j1.a1.jsonl", line({
    provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", serviceTier: "flex", stopReason: "error", cost: 0,
  }));
  await put(dir, "finders/standard.j1.a1.jsonl", line({
    provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", input: 300, output: 3, cost: 0.003, estimated_cost: 0.003,
    serviceTier: "default", responseId: "deepinfra-response-probe",
  }));
  const found = await record(q, job.id, dir);
  q.recordRunUsage(job.id, 1, found); // a recovery re-record must not count any invocation twice
  q.transition(job.id, "failed", "error");
  const summary = q.providerCostSummary(job.id)!;
  expect(summary.ds.cost_usd).toBeCloseTo(0.004, 10);
  expect(summary.glm.cost_usd).toBe(0);
  expect(summary.ant.cost_usd).toBe(0);
  const details = found.sources.flatMap(s => detailsOf(s));
  expect(details).toHaveLength(3);
  expect(details.map(d => [d.service_tier, d.outcome])).toEqual([
    ["flex", "failed"],
    ["flex", "failed"],
    ["default", "success"],
  ]);
  expect(details.find(d => d.response_id === "deepinfra-response-probe")).toMatchObject({ cost_usd: 0.003, outcome: "success" });
  // The explicit zero-charge rejection is reported evidence, not missing money.
  expect(details.filter(d => d.cost_usd === 0).every(d => d.cost_known && d.cost_basis === "provider_estimate")).toBe(true);
});

// case: PCO-005
test("provider totals span every stage and survive a failed review", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "finders/ds-a.j1.a1.jsonl", line({ provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", input: 10, output: 1, cost: 0.01, estimated_cost: 0.01 }));
  await put(dir, "finders/ds-b.j1.a1.jsonl", line({ provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", input: 20, output: 2, cost: 0.02, estimated_cost: 0.02 }));
  await put(dir, "finders/glm.j1.a1.jsonl", line({ provider: "openrouter-flux", model: "z-ai/glm-5.3-flash", input: 30, output: 3, cost: 0.03 }));
  await put(dir, "orchestrator.j1.a1.jsonl", line({ provider: "anthropic-credits", model: "claude-sonnet-5-5", input: 40, output: 4, cost: 0.04 }));
  await put(dir, "triage.json", JSON.stringify({ shape: "focused", job_attempt: 1, cost_usd: 0.05 }));
  await record(q, job.id, dir);
  q.transition(job.id, "failed", "error");
  const summary = q.providerCostSummary(job.id)!;
  expect(summary.ds.cost_usd).toBeCloseTo(0.03, 10);
  expect(summary.glm.cost_usd).toBeCloseTo(0.03, 10);
  expect(summary.ant.cost_usd).toBeCloseTo(0.04, 10);
  expect(summary.other.cost_usd).toBeCloseTo(0.05, 10);
  expect(summary.unknown.cost_usd).toBe(0);
  expect(summary.ds.input_tokens).toBe(30);
  expect(summary.ds.output_tokens).toBe(3);
});

// case: PCO-006
test("observed Anthropic subscription ticks Sub while ANT keeps only real API cash", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "orchestrator.j1.a1.jsonl", line({ provider: "anthropic-credits", model: "claude-sonnet-5-5", input: 200, output: 20, cost: 0.20 }));
  await put(dir, "finders/sub.j1.a1.jsonl", line({ provider: "claude-code", model: "claude-opus-5-5", input: 48, output: 100, cacheRead: 5, cost: 7.21 }));
  await record(q, job.id, dir);
  q.transition(job.id, "failed", "error");
  const summary = q.providerCostSummary(job.id)!;
  expect(summary.ant.cost_usd).toBeCloseTo(0.20, 10); // no fictional cash for subscription tokens
  expect(summary.ant.subscription_cost_usd).toBeCloseTo(7.21, 10);
  expect(summary.ant.subscription_tokens).toBe(153);
  expect(summary.anthropic_subscription_used).toBe(true);

  const emptyDir = await workDir();
  const second = await (async () => {
    const q2 = new QueueStore(":memory:", 2, () => new Date("2026-11-06T11:00:00.000Z"));
    strays.push(q2);
    const { job: j2 } = q2.enqueue({ repo: "acme/example-service", pr: 8, head_sha: "bbbb2222cccc3333", base_ref: "main" });
    q2.claimNext();
    return { q: q2, job: j2 };
  })();
  await put(emptyDir, "finders/sub-attempt.j1.a1.jsonl", line({ provider: "claude-code", model: "claude-opus-5-5" }));
  await record(second.q, second.job.id, emptyDir);
  second.q.transition(second.job.id, "failed", "error");
  const attempted = second.q.providerCostSummary(second.job.id)!;
  // Merely attempting subscription produces no observed usage, so Sub stays unticked and nothing is charged.
  expect(attempted.anthropic_subscription_used).toBe(false);
  expect(attempted.ant).toMatchObject({ cost_usd: 0, subscription_tokens: 0, subscription_cost_usd: 0 });
});

// case: PCO-007
test("provider accounting survives a database reopen and the deletion of the raw logs without repricing", async () => {
  const dir = await workDir();
  const runs = await workDir();
  const dbPath = join(dir, "state.db");
  const clock = () => new Date("2026-11-06T12:00:00.000Z");
  let q = new QueueStore(dbPath, 2, clock);
  const { job } = q.enqueue({ repo: "acme/example-service", pr: 9, head_sha: "cccc3333dddd4444", base_ref: "main" });
  q.claimNext();
  await put(runs, "finders/ds.j1.a1.jsonl", line({
    provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", input: 1000, output: 100, cost: 0.02, estimated_cost: 0.02,
    serviceTier: "flex", responseId: "deepinfra-response-probe", timestamp: 1_793_966_340_000,
  }));
  await put(runs, "finders/haiku.j1.a1.jsonl", line({ provider: "anthropic-credits", model: "claude-haiku-5-5", input: 1000, output: 100 }));
  await put(runs, "finders/sub.j1.a1.jsonl", line({ provider: "claude-code", model: "claude-opus-5-5", input: 10, output: 1, cost: 0.5 }));
  await record(q, job.id, runs);
  q.transition(job.id, "failed", "error");
  const first = q.providerCostSummary(job.id)!;
  const rows = q.runUsage(job.id);
  q.close();

  q = new QueueStore(dbPath, 2, clock);
  try {
    const reopened = q.providerCostSummary(job.id)!;
    expect(reopened).toEqual(first);
    expect(q.runUsage(job.id).map(r => r.provider_usage)).toEqual(rows.map(r => r.provider_usage));
    expect(q.runUsage(job.id).every(r => r.recorded_at === "2026-11-06T12:00:00.000Z")).toBe(true);
    const dsDetail = q.runUsage(job.id).find(r => r.source === "finders/ds.j1.a1.jsonl")!.provider_usage![0]!;
    expect(dsDetail).toMatchObject({ occurred_at: "2026-11-06T11:59:00.000Z", response_id: "deepinfra-response-probe", service_tier: "flex" });
    // Reading history never needs the raw logs; deleting them must not reprice or zero the stored evidence.
    await rm(runs, { recursive: true, force: true });
    expect(q.providerCostSummary(job.id)).toEqual(first);
  } finally {
    q.close();
  }
  expect(first.ds.cost_usd).toBeCloseTo(0.02, 10);
  expect(first.ant.cost_usd).toBeCloseTo(0.00015, 10);
  expect(first.ant.subscription_cost_usd).toBeCloseTo(0.5, 10);
});

// case: PCO-002
test("positive native estimates stay intact at Haiku's boundary and above it for other Anthropic models", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "finders/haiku-exact.j1.a1.jsonl", line({
    provider: "anthropic-credits", model: "claude-haiku-5-5", input: 90_000, cacheRead: 10_000, output: 1000, cost: 0.013337,
  }));
  await put(dir, "merge.j1.a1.jsonl", line({
    provider: "anthropic-credits", model: "claude-sonnet-5-5", input: 200_000, output: 1000, cost: 0.076543,
  }));
  await record(q, job.id, dir);
  q.transition(job.id, "failed", "error");
  // These are observed native estimates, not values recomputed from the fallback table.
  // Only Haiku prompts strictly over 100K have the documented flat-profile correction.
  const ant = q.providerCostSummary(job.id)!.ant;
  expect(ant.cost_usd).toBeCloseTo(0.08988, 10);
  expect(ant).toMatchObject({ cost_known: true, estimated: true, input_tokens: 290_000, output_tokens: 2000 });
});

// case: PCO-003
// case: PCO-006
test("legacy verify, orchestrator and haiku sources are attributed from real source shapes", () => {
  const row = (source: string, over: Partial<{ cost_usd: number; input_tokens: number; output_tokens: number }> = {}) => ({
    source, cost_usd: 0.01, cost_known: true, input_tokens: 100, output_tokens: 10, cache_tokens: 0, ...over,
  });
  const ds = summarizeProviderCosts([
    row("verify/batch-3.j1.a1.input.openrouter-flux--deepseek--deepseek-v4.1-flash-1017.jsonl"),
    row("verify/batch-3.j1.a2.input.openrouter-flux--deepseek--deepseek-v4.1-flash-1017.a2.jsonl"),
  ], true);
  expect(ds.ds.cost_usd).toBeCloseTo(0.02, 10);
  expect(ds.unknown.cost_usd).toBe(0);

  const glm = summarizeProviderCosts([
    row("verify/batch-3.j1.a3.input.openrouter-flux--z-ai--glm-5.3-flash.a3.jsonl"),
    row("verify/second-look.j1.openrouter-flux--z-ai--glm-5.3-flash.jsonl"),
  ], true);
  expect(glm.glm.cost_usd).toBeCloseTo(0.02, 10);
  expect(glm.unknown.cost_usd).toBe(0);

  const orch = summarizeProviderCosts([row("orchestrator.j1.p1.b1.a1.jsonl", { cost_usd: 0.282581 })], true);
  expect(orch.ant.cost_usd).toBeCloseTo(0.282581, 10);
  expect(orch.ant.cost_known).toBe(true);
  expect(orch.unknown.cost_usd).toBe(0);
  expect(orch.anthropic_subscription_used).toBe(false);

  const haiku = summarizeProviderCosts([
    row("finder-work/claude-code%2Fclaude-haiku-5-5/p0~hygiene.j1.a1.jsonl", { cost_usd: 0 }),
    row("orchestrator.j1.p1.b1.a1.jsonl", { cost_usd: 0.2 }),
  ], true);
  expect(haiku.ant.subscription_tokens).toBe(110);
  expect(haiku.anthropic_subscription_used).toBe(true);
});

// case: PCO-003
test("legacy sources that name no provider stay unknown and leave the subscription flag undecided", () => {
  const summary = summarizeProviderCosts([
    { source: "merge.1.j1.p1.a1.jsonl", cost_usd: 0, cost_known: true, input_tokens: 500, output_tokens: 20, cache_tokens: 0 },
    { source: "orchestrator.j1.p1.b1.a1.jsonl", cost_usd: 0, cost_known: true, input_tokens: 500, output_tokens: 20, cache_tokens: 0 },
  ], true);
  expect(summary.unknown).toMatchObject({ input_tokens: 1000, output_tokens: 40 });
  expect(summary.ant.input_tokens).toBe(0);
  expect(summary.anthropic_subscription_used).toBeNull();
});

test("unsuffixed metered providers and metered anthropic API calls are priced without ticking subscription", async () => {
  const dir = await workDir();
  const { q, job } = queued();
  await put(dir, "finders/di.j1.a1.jsonl", line({ provider: "deepinfra", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", input: 1000, output: 100, cost: 0.02, estimated_cost: 0.02 }));
  await put(dir, "finders/os.j1.a1.jsonl", line({ provider: "openscale", model: "deepseek-v4.1-flash-1017", input: 1_000_000, output: 100_000 }));
  await put(dir, "finders/rf.j1.a1.jsonl", line({ provider: "refuseless", model: "deepseek-v4.1-flash-fast", input: 1_000_000, output: 100_000 }));
  await put(dir, "finders/or.j1.a1.jsonl", line({ provider: "openrouter", model: "z-ai/glm-5.3-flash", input: 1_000_000, output: 100_000 }));
  await put(dir, "finders/ant.j1.a1.jsonl", line({ provider: "anthropic", model: "claude-haiku-5-5", input: 1000, output: 100 }));
  await put(dir, "finders/xai.j1.a1.jsonl", line({ provider: "xai", model: "grok-4.6", input: 1_000_000, output: 100_000 }));
  await put(dir, "finders/openai.j1.a1.jsonl", line({ provider: "openai", model: "gpt-6.1-sol", input: 1_000_000, output: 100_000 }));
  await record(q, job.id, dir);
  q.transition(job.id, "failed", "error");
  const summary = q.providerCostSummary(job.id)!;
  expect(summary.ds.cost_usd).toBeCloseTo(0.02 + 0.084 + 0.018, 10);
  expect(summary.glm.cost_usd).toBeCloseTo(0.0537, 10);
  expect(summary.ant.cost_usd).toBeCloseTo(0.00015, 10);
  expect(summary.ant.subscription_tokens).toBe(0);
  expect(summary.other.cost_usd).toBeCloseTo(4.5 + 3.5, 10);
  expect(summary.unknown.cost_usd).toBe(0);
  expect(summary.anthropic_subscription_used).toBe(false);
});
