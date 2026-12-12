import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadGlobalConfig } from "../lib/config.ts";
import type { Candidate, StageRouting } from "../lib/types.ts";
import { runPipelineVerify } from "../pipeline/verify.ts";
import { runMerge, runOrchestrator } from "./command.ts";
import { cand, report } from "./fixture.test-helpers.ts";
import { buildOrchestratorInput } from "./input.ts";

// Fake omp: logs argv and cwd, answers by stage (prompt file) and model. FAKE_SONNET=fail makes Sonnet exit 1 with
// no text; FAKE_SONNET=refute makes Sonnet refute every finding. Every other model upholds.
const FAKE = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const argv = process.argv.slice(2);
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv, cwd: process.cwd() }) + "\\n");
const model = argv[argv.indexOf("--model") + 1];
const files = argv.filter(a => a.startsWith("@")).map(a => a.slice(1));
const input = await Bun.file(files.at(-1)).json();
const sonnet = model === "anthropic/claude-sonnet-5-5";
let value;
if (files[0].endsWith("/verify.md")) {
  if (sonnet && process.env.FAKE_SONNET === "fail") process.exit(1);
  value = input.items.map(it => sonnet && process.env.FAKE_SONNET === "refute"
    ? { finding_id: it.finding_id, verdict: "refuted", reason: "not real", counter_evidence: "func A() {}" }
    : { finding_id: it.finding_id, verdict: "upheld", reason: "real on " + model });
} else if (files[0].endsWith("/consolidate-worker.md")) {
  value = { groups: [{ members: input.groups.flatMap(g => g.members.map(m => m.id)), root_cause: "same cause" }] };
} else {
  value = { walkthrough: ["checked"], keep: [], reject: [...input.items, ...input.refuted].map(it => ({ item: it.id, reason: "not actionable" })) };
}
console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_end", content: JSON.stringify(value) } }));
const slash = model.indexOf("/");
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", provider: model.slice(0, slash), model: model.slice(slash + 1), stopReason: "stop", usage: { input: 10, output: 2, cost: { total: 0 } } } }));
`;

let root = "";
let bin = "";
let log = "";
let stages: StageRouting;
let profile = "";
let n = 0;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-stages-"));
  bin = join(root, "omp");
  await Bun.write(bin, FAKE);
  await chmod(bin, 0o755);
  await mkdir(join(root, "head"));
  await Bun.write(join(root, "head/a.go"), "package a\nfunc A() {}\n");
  const cfg = await loadGlobalConfig();
  stages = cfg.stages!;
  profile = cfg.omp?.v2_profile ?? "open-review-bot";
});
afterEach(() => {
  delete process.env.FAKE_SONNET;
});
afterAll(async () => {
  delete process.env.FAKE_LOG;
  await Bun.$`trash -- ${root}`.quiet().nothrow();
});

async function fresh() {
  const dir = join(root, `t${++n}`);
  await mkdir(dir, { recursive: true });
  log = join(dir, "calls.jsonl");
  process.env.FAKE_LOG = log;
  return dir;
}
async function calls(): Promise<{ argv: string[]; cwd: string }[]> {
  return (await Bun.file(log).text()).trim().split("\n").map(line => JSON.parse(line));
}
const flag = (argv: string[], name: string) => argv[argv.indexOf(name) + 1];
const candidate = (severity: Candidate["severity"]) => cand("a", { file: "a.go", line: 2, evidence: "func A() {}", severity });

// A stage fallback is opt-in configuration; these tests supply their own.
const FALLBACK = { model: "fake/fallback", thinking: "high" as const, runner: "omp" as const };

function verify(outDir: string, severity: Candidate["severity"] = "MEDIUM") {
  return runPipelineVerify({
    candidates: [candidate(severity)],
    headDir: join(root, "head"),
    outDir,
    primary: { model: stages.verify.model, thinking: stages.verify.thinking, runner: "omp" },
    fallbacks: [FALLBACK],
    concurrency: stages.verify.concurrency,
    timeoutSec: 30,
    retries: 0,
    ompBin: bin,
  });
}

test("configured agent stages use expected models and no provider fallbacks", () => {
  expect([stages.verify.model, stages.verify.thinking]).toEqual(["anthropic/claude-sonnet-5-5", "medium"]);
  expect([stages.merge.model, stages.merge.thinking]).toEqual(["anthropic/claude-sonnet-5-5", "medium"]);
  expect([stages.orchestrate.model, stages.orchestrate.thinking]).toEqual(["anthropic/claude-opus-5-5", "medium"]);
  for (const stage of [stages.verify, stages.merge, stages.orchestrate]) expect(stage.fallbacks).toEqual([]);
});

test("verify runs a Sonnet subscription agent in the head tree with read-only tools on the flux-review profile", async () => {
  const out = await fresh();
  const rows = await verify(out);
  expect(rows).toMatchObject([{ finding_id: "a", verdict: "upheld", model: "anthropic/claude-sonnet-5-5" }]);
  const [call, ...rest] = await calls();
  expect(rest).toHaveLength(0);
  expect(call!.cwd).toBe(join(root, "head"));
  expect(flag(call!.argv, "--profile")).toBe(profile);
  expect(flag(call!.argv, "--model")).toBe("anthropic/claude-sonnet-5-5");
  expect(flag(call!.argv, "--thinking")).toBe("medium");
  expect(call!.argv.filter(a => a.startsWith("--tools"))).toEqual(["--tools=read,grep,find,ast_grep,lsp"]);
  // The verdict log keeps the usage name the run-cost scanner reads.
  expect(await Bun.file(join(out, "verify/batch-00.j1.a1.input.anthropic--claude-sonnet-5-5.jsonl")).exists()).toBe(true);
});

test("verify falls back to the configured fallback when the Sonnet session fails", async () => {
  const out = await fresh();
  process.env.FAKE_SONNET = "fail";
  const rows = await verify(out);
  expect(rows).toMatchObject([{ finding_id: "a", verdict: "upheld", model: "fake/fallback" }]);
  expect((await calls()).map(c => [flag(c.argv, "--model"), flag(c.argv, "--thinking")])).toEqual([
    ["anthropic/claude-sonnet-5-5", "medium"],
    ["fake/fallback", "high"],
  ]);
});

test("a Sonnet-refuted HIGH finding gets its second look on the configured fallback", async () => {
  const out = await fresh();
  process.env.FAKE_SONNET = "refute";
  const rows = await verify(out, "HIGH");
  expect(rows).toMatchObject([{ finding_id: "a", verdict: "upheld", model: "fake/fallback" }]);
  const looks = await calls();
  expect(looks.map(c => flag(c.argv, "--model"))).toEqual(["anthropic/claude-sonnet-5-5", "fake/fallback"]);
  expect(looks[1]!.argv.some(a => a.includes("second-look"))).toBe(true);
});

test("merge runs one Sonnet agent session in the head tree and keeps the merged.json shape", async () => {
  const out = await fresh();
  const r = await runMerge(report(), out, stages.merge.model, stages.merge.thinking, { treeDir: join(root, "head"), ompBin: bin });
  expect(r.merged.groups.map(g => g.members)).toEqual([["a", "b", "c", "s"]]);
  expect(r.metrics.calls).toBe(1);
  const [call] = await calls();
  expect(call!.cwd).toBe(join(root, "head"));
  expect([flag(call!.argv, "--profile"), flag(call!.argv, "--model")]).toEqual([profile, "anthropic/claude-sonnet-5-5"]);
  expect(call!.argv).toContain("--tools=read,grep,find,ast_grep,lsp");
});

test("final review runs an Opus subscription agent capped at 10 tool calls on files named in the findings", async () => {
  const out = await fresh();
  const rep = report();
  const merged = (await runMerge(rep, out, stages.merge.model, stages.merge.thinking, { treeDir: join(root, "head"), ompBin: bin })).merged;
  const input = buildOrchestratorInput(rep, merged, new Map());
  const r = await runOrchestrator(rep, merged, input, out, stages.orchestrate.model, stages.orchestrate.thinking, { treeDir: join(root, "head"), ompBin: bin, memorySkips: [] });
  expect(r.metrics.model).toBe("anthropic/claude-opus-5-5");
  const final = (await calls()).filter(c => c.argv.some(a => a.endsWith("/orchestrator.md")));
  expect(final).toHaveLength(1);
  const argv = final[0]!.argv;
  expect(final[0]!.cwd).toBe(join(root, "head"));
  expect([flag(argv, "--profile"), flag(argv, "--model"), flag(argv, "--thinking")]).toEqual([profile, "anthropic/claude-opus-5-5", "medium"]);
  expect(argv).toContain("--tools=read,grep,find,ast_grep,lsp");
  expect(argv.at(-1)).toContain("at most 10 tool calls");
  expect(argv.at(-1)).toContain("read only files named in the findings");
});

test("runMerge and runOrchestrator propagate opts.runner override to runOmp", async () => {
  const out = await fresh();
  const customBin = join(root, "custom-codex-bin");
  const seenArgv: string[][] = [];
  await Bun.write(customBin, `#!/usr/bin/env bun
import { readFileSync, appendFileSync } from "node:fs";
const argv = process.argv.slice(2);
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv, cwd: process.cwd() }) + "\\n");
const stdin = readFileSync(0, "utf8");
const text = stdin.includes("consolidate-worker.md")
  ? JSON.stringify({ groups: [{ members: ["a", "b", "c", "s"], root_cause: "same cause" }] })
  : JSON.stringify({ walkthrough: ["ok"], keep: [], reject: [{ item: "M1", reason: "skip" }] });
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
`);
  await chmod(customBin, 0o755);
  const rep = report();
  const mergeRes = await runMerge(rep, out, "openai/gpt-6.1-sol", "medium", {
    treeDir: join(root, "head"),
    ompBin: customBin,
    runner: "codex",
  });
  expect(mergeRes.merged.groups).toHaveLength(1);
  const input = buildOrchestratorInput(rep, mergeRes.merged, new Map());
  const orchRes = await runOrchestrator(rep, mergeRes.merged, input, out, "openai/gpt-6.1-sol", "medium", {
    treeDir: join(root, "head"),
    ompBin: customBin,
    runner: "codex",
    memorySkips: [],
  });
  expect(orchRes.error).toBeUndefined();
  for (const c of await calls()) {
    seenArgv.push(c.argv);
    expect(c.argv.slice(0, 6)).toEqual(["exec", "--json", "--ephemeral", "--sandbox", "read-only", "--skip-git-repo-check"]);
  }
  expect(seenArgv).toHaveLength(2);
});
