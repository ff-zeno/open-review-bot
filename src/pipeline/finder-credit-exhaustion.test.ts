import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { ROOT } from "../lib/config.ts";
import type { BuildPacketsResult } from "../finders/types.ts";
import type { LlmCall } from "../llm/client.ts";
import type { StageRouting } from "../lib/types.ts";
import { runFinderEnsemble } from "./index.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await Bun.$`trash -- ${root}`.quiet();
});

// case: ACR-002
test("exhausted Anthropic credits fail only that finder lane, with no subscription call", async () => {
  const root = await mkdtemp(join(ROOT, ".anthropic-finder-test-")); roots.push(root);
  for (const dir of ["prompts", "run"]) await mkdir(join(root, dir));
  await Bun.write(join(root, "prompts/correctness.md"), "Find correctness bugs");
  const cluster = { id: "pkg", files: ["a.go"], lanes: ["correctness"], tags: [], tokens: 1, critical_finder: true, compressed: { total_tokens: 1, dropped: [], files: [{ path: "a.go", status: "modified", risk: 1, tokens: 1, patch: "+func A() {}" }] }, relmap: {}, hints: [] };
  const built = { packets: [{ id: "p0", tokens: 1, lanes: ["correctness"], clusters: [cluster] }], passes: [{ packet_id: "p0", lane: "correctness", cluster_ids: ["pkg"] }], plan: { clusters: [cluster] } } as unknown as BuildPacketsResult;
  const stages: StageRouting["finders"] = { models: [{ model: "anthropic-credits/claude-haiku-5-5", thinking: "high" }, { model: "refuseless-flux/glm-5.3-flash-abliterated", thinking: "low" }], extra_models: [], frontier: null, concurrency: 1, timeout_s: 10 };
  const models: string[] = [];
  const call: LlmCall = async req => {
    models.push(req.model);
    const now = Date.now();
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    if (req.model.startsWith("anthropic-credits/")) {
      return { provider: "anthropic", model: "claude-haiku-5-5", text: "", stopReason: "error", status: 400, errorMessage: "400 Your credit balance is too low to access the Anthropic API.", timedOut: false, stalled: false, usage, startedAt: now, completedAt: now };
    }
    return { provider: "refuseless", model: "glm", text: JSON.stringify({ findings: [] }), stopReason: "stop", timedOut: false, stalled: false, usage, startedAt: now, completedAt: now };
  };
  const finder = await runFinderEnsemble({ built, stages, runDir: join(root, "run"), promptDir: join(root, "prompts"), call, log: () => {} });
  expect(finder.find(row => row.model.startsWith("anthropic-credits/"))?.error).toMatch(/credits exhausted; finders do not fall back to a subscription/);
  expect(finder.find(row => row.model.startsWith("refuseless-flux/"))?.error).toBeUndefined();
  expect(models.filter(m => m.startsWith("anthropic-credits/"))).toHaveLength(1);
  expect(models.some(m => m.startsWith("anthropic/"))).toBe(false);
});
