import { afterEach, expect, test } from "bun:test";
import { chmod, copyFile, mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { loadGlobalConfig, ROOT } from "../lib/config.ts";
import { collectRunCost } from "../metrics/run-cost.ts";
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
  expect(finder.find(row => row.model.startsWith("anthropic-credits/"))?.error).toContain("credit balance is too low");
  expect(finder.find(row => row.model.startsWith("refuseless-flux/"))?.error).toBeUndefined();
  expect(models.filter(m => m.startsWith("anthropic-credits/"))).toHaveLength(1);
  expect(models.some(m => m.startsWith("anthropic/"))).toBe(false);
});

// case: RECIPE-001
// case: RECIPE-002
test("the default Haiku and critical Opus finders retry the same packet without tools or an API key", async () => {
  const root = await mkdtemp(join(ROOT, ".finder-recipe-"));
  roots.push(root);
  await mkdir(join(root, "config"));
  await copyFile(join(ROOT, "config/open-review-bot.example.yml"), join(root, "config/open-review-bot.yml"));
  const cfg = await loadGlobalConfig(root);
  if (!cfg.stages) throw new Error("missing launch recipe");
  const bin = join(root, "fake-claude");
  await Bun.write(bin, `#!/usr/bin/env bun
const args = process.argv.slice(2);
const model = args[args.indexOf("--model") + 1];
const prompt = await Bun.stdin.text();
if (args[args.indexOf("--tools") + 1] !== "" || !args.includes("--strict-mcp-config") ||
    !args.includes("--safe-mode") || process.env.ANTHROPIC_API_KEY ||
    !prompt.includes("x.Foo()") || !prompt.includes("Find correctness bugs")) process.exit(1);
console.log(JSON.stringify({ type: "system", subtype: "init", apiKeySource: "none", model }));
console.log(JSON.stringify({ type: "result", subtype: "success", result: '{"findings":[]}', total_cost_usd: 1, usage: { input_tokens: 21, output_tokens: 6 } }));
`);
  await chmod(bin, 0o700);
  await Bun.write(join(root, "correctness.md"), "Find correctness bugs");
  const cluster = { id: "pkg", files: ["a.go"], lanes: ["correctness"], tags: [], tokens: 1, critical_finder: true, compressed: { total_tokens: 1, dropped: [], files: [{ path: "a.go", status: "modified", risk: 1, tokens: 1, patch: "+x.Foo()" }] }, relmap: {}, hints: [] };
  const built = { packets: [{ id: "p0", tokens: 1, lanes: ["correctness"], clusters: [cluster] }], passes: [{ packet_id: "p0", lane: "correctness", cluster_ids: ["pkg"] }], plan: { clusters: [cluster] } } as unknown as BuildPacketsResult;
  const runDir = join(root, "run");
  const call: LlmCall = async req => {
    const [provider, model] = req.model.split("/");
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const base = { provider: provider!, model: model!, usage, startedAt: 1, completedAt: 2, timedOut: false, stalled: false };
    return provider === "anthropic"
      ? { ...base, stopReason: "error", text: "", status: 400, errorMessage: "Your credit balance is too low" }
      : { ...base, stopReason: "stop", text: '{"findings":[]}' };
  };
  const records = await runFinderEnsemble({ built, stages: cfg.stages.finders, runDir, promptDir: root, claudeBinary: bin, call });
  expect(records.map(r => r.error).filter(Boolean)).toEqual([]);
  const details = (await collectRunCost(runDir)).sources.flatMap(s => s.provider_usage ?? []);
  for (const model of ["claude-haiku-5-5", "claude-opus-5-5"]) {
    expect(details.filter(d => d.model === model).map(d => [d.provider, d.outcome, d.cost_usd, d.subscription_cost_usd]).sort())
      .toEqual([["anthropic", "failed", 0, 0], ["claude-code", "success", 0, 1]]);
  }
});
