import { afterEach, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadGlobalConfig, ROOT } from "../lib/config.ts";
import type { GlobalConfig, RepoConfig } from "../lib/types.ts";
import { collectRunCost } from "../metrics/run-cost.ts";
import { QueueStore } from "../queue/store.ts";
import { OPENAI_LUNA_USD_PER_INPUT_TOKEN, type RouteFetch } from "../route/types.ts";
import { runTriage } from "../triage/index.ts";
import { runV2Pipeline, type RunV2Opts } from "./index.ts";

const STOP = "attempt-cost: stop after route";
const PATCH = "diff --git a/src/f0.go b/src/f0.go\n--- a/src/f0.go\n+++ b/src/f0.go\n@@ -0,0 +1,1 @@\n+x\n";
const MONTH = new Date("2026-10-22T00:00:00.000Z");

/** Distinct billed token counts so each attempt/stage has a unique cost. */
const TOKENS = { t1: 100_000, r1: 200_000, t2: 300_000, r2: 400_000, standalone: 500_000 } as const;
const usd = (tokens: number) => tokens * OPENAI_LUNA_USD_PER_INPUT_TOKEN;

const repoCfg: RepoConfig = {
  name: "owner/example",
  pack: "go",
  base_branches: ["main"],
  clone_url: "",
  max_inline: 10,
  gitleaks_config: null,
  deny_paths: [],
  lanes: { correctness: { triggers: ["**"] }, security: { triggers: ["**"] } },
};

const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});

async function workDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "attempt-cost-"));
  roots.push(dir);
  return dir;
}

function cfg(work_dir: string): GlobalConfig {
  const pick = { model: "openai-codex/gpt-6-luna", thinking: null };
  return {
    root: ROOT,
    mode: "shadow",
    pipeline: "v2",
    work_dir,
    state_db: join(work_dir, "state.db"),
    omp: {
      binary: "omp",
      profile: "review",
      v2_profile: "flux-review",
      coordinator_model: "anthropic-credits/claude-opus-5-5",
      coordinator_thinking: "low",
    },
    infisical: {
      project_id: "proj-id",
      env: "prod",
      path: "/flux-review",
      anthropic_key_env: "FLUX_REVIEW_ANTHROPIC_API_KEY",
      github_app_id_env: "FLUX_REVIEW_GH_APP_ID",
      github_app_private_key_env: "FLUX_REVIEW_GH_APP_PRIVATE_KEY",
    },
    concurrency: 2,
    omp_process_limit: 14,
    poll_interval_s: 60,
    coordinator_timeout_min: 30,
    retention: { run_days: 30, work_size_cap_gb: 20 },
    stages: {
      route: { model: "openai", thinking: null, fallbacks: [] },
      finders: { models: [pick], extra_models: [], frontier: null, concurrency: 1, timeout_s: 30 },
      merge: { ...pick, fallbacks: [] },
      verify: { ...pick, fallbacks: [], concurrency: 1, timeout_s: 30, retries: 0 },
      orchestrate: { ...pick, fallbacks: [] },
    },
  };
}

type Kind = "triage" | "route";
type FakeCall = { kind: Kind; tokens: number };

function installFake(opts: { triageTokens: number; routeTokens: number; criticalBehavior: number }): { calls: FakeCall[]; restore: () => void } {
  const calls: FakeCall[] = [];
  const prevKey = process.env.FLUX_REVIEW_OPENAI_DECISIONS_API_KEY;
  process.env.FLUX_REVIEW_OPENAI_DECISIONS_API_KEY = "test-attempt-cost";
  const orig = globalThis.fetch;
  const fake: RouteFetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.includes("/v1/decisions")) throw new Error(`unexpected fetch ${url}`);
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      questions?: { type?: string; name?: string }[];
    };
    const questions = body.questions ?? [];
    const kind: Kind = questions.some(q => q.name === "mechanical" || q.name === "critical_behavior") ? "triage" : "route";
    const tokens = kind === "triage" ? opts.triageTokens : opts.routeTokens;
    calls.push({ kind, tokens });
    const answers = questions.map(q => {
      if (q.type === "score" || q.name === "criticality") return { type: "score", name: q.name ?? "criticality", score: 0 };
      const name = q.name ?? "";
      const probability = name === "critical_behavior" ? opts.criticalBehavior : name === "mechanical" ? 0.01 : 0.8;
      return { type: "predicate", name, probability };
    });
    return Response.json({ answers, usage: { input_tokens: tokens, output_tokens: 1 } });
  };
  globalThis.fetch = fake as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = orig;
      if (prevKey === undefined) delete process.env.FLUX_REVIEW_OPENAI_DECISIONS_API_KEY;
      else process.env.FLUX_REVIEW_OPENAI_DECISIONS_API_KEY = prevKey;
    },
  };
}

async function layout(dir: string): Promise<{ runDir: string; headDir: string; diffPath: string; config: GlobalConfig }> {
  const runDir = join(dir, "run");
  const headDir = join(dir, "head");
  await mkdir(runDir, { recursive: true });
  await mkdir(headDir, { recursive: true });
  const diffPath = join(dir, "incoming.patch");
  await Bun.write(diffPath, PATCH);
  return { runDir, headDir, diffPath, config: cfg(dir) };
}

async function throughRoute(opts: RunV2Opts): Promise<void> {
  try {
    await runV2Pipeline({
      ...opts,
      log: opts.log ?? (() => {}),
      onStage: (stage, detail) => {
        opts.onStage?.(stage, detail);
        if (stage === "compress") throw new Error(STOP);
      },
    });
    throw new Error("expected pipeline to stop after route");
  } catch (e) {
    if (!(e instanceof Error) || e.message !== STOP) throw e;
  }
}

function ledger(q: QueueStore, jobId: string): [number, string, number][] {
  return q.runUsage(jobId).map(r => [r.attempt, r.source, r.cost_usd]);
}

// case: PRV-040
// case: PRV-041
// case: PRV-042
test("two v2 attempts record each billed stage once, including a partial failure", async () => {
  const dir = await workDir();
  const { runDir, headDir, diffPath, config } = await layout(dir);
  const q = new QueueStore(":memory:", 2, () => new Date("2026-10-22T10:00:00.000Z"));
  const { job } = q.enqueue({ repo: "owner/example", pr: 42, head_sha: "aaaa1111bbbb2222", base_ref: "main" });
  const base = { cfg: config, repo: repoCfg, runDir, headDir, diffPath };

  const a1 = installFake({ triageTokens: TOKENS.t1, routeTokens: TOKENS.r1, criticalBehavior: 0.01 });
  try {
    await throughRoute({ ...base, attempt: 1 });
  } finally {
    a1.restore();
  }
  expect(a1.calls.map(c => c.kind)).toEqual(["triage", "route"]);
  q.recordRunUsage(job.id, 1, await collectRunCost(runDir));
  q.recordRunUsage(job.id, 1, await collectRunCost(runDir));
  expect(ledger(q, job.id)).toEqual([
    [1, "route.json", usd(TOKENS.r1)],
    [1, "triage.json", usd(TOKENS.t1)],
  ]);
  expect(q.monthSpendUsd(MONTH)).toBeCloseTo(usd(TOKENS.t1) + usd(TOKENS.r1), 10);

  const a2 = installFake({ triageTokens: TOKENS.t2, routeTokens: TOKENS.r2, criticalBehavior: 0.01 });
  try {
    await throughRoute({ ...base, attempt: 2 });
  } finally {
    a2.restore();
  }
  expect(a2.calls.map(c => c.kind)).toEqual(["triage", "route"]);
  q.recordRunUsage(job.id, 2, await collectRunCost(runDir));
  const rows = [
    [1, "route.json", usd(TOKENS.r1)],
    [1, "triage.json", usd(TOKENS.t1)],
    [2, "route.json", usd(TOKENS.r2)],
    [2, "triage.json", usd(TOKENS.t2)],
  ] as [number, string, number][];
  expect(ledger(q, job.id)).toEqual(rows);
  const total = usd(TOKENS.t1) + usd(TOKENS.r1) + usd(TOKENS.t2) + usd(TOKENS.r2);
  expect(q.monthSpendUsd(MONTH)).toBeCloseTo(total, 10);

  q.recordRunUsage(job.id, 2, await collectRunCost(runDir));
  q.recordRunUsage(job.id, 1, await collectRunCost(runDir));
  expect(ledger(q, job.id)).toEqual(rows);
  expect(q.monthSpendUsd(MONTH)).toBeCloseTo(total, 10);
});

// case: RECIPE-001
test("the launch template runs both Decisions calls and flags a critical change for Opus", async () => {
  const dir = await workDir();
  const { runDir, headDir, diffPath, config } = await layout(dir);
  await mkdir(join(dir, "config"));
  await copyFile(join(ROOT, "config/open-review-bot.example.yml"), join(dir, "config/open-review-bot.yml"));
  const { stages } = await loadGlobalConfig(dir);
  const fake = installFake({ triageTokens: 500, routeTokens: 250, criticalBehavior: 0.95 });
  try {
    await throughRoute({ cfg: { ...config, stages }, repo: repoCfg, runDir, headDir, diffPath });
  } finally {
    fake.restore();
  }
  expect(fake.calls.map(c => c.kind)).toEqual(["triage", "route"]);
  const { plan } = await Bun.file(join(runDir, "route.json")).json();
  expect(plan.clusters).toContainEqual(expect.objectContaining({ critical_finder: true, files: ["src/f0.go"] }));
});

// case: PRV-042
test("critical-behavior rewrite stamps the producing attempt on triage.json", async () => {
  const dir = await workDir();
  const { runDir, headDir, diffPath, config } = await layout(dir);
  const fake = installFake({ triageTokens: TOKENS.t2, routeTokens: TOKENS.r2, criticalBehavior: 0.95 });
  try {
    await throughRoute({ cfg: config, repo: repoCfg, runDir, headDir, diffPath, attempt: 2 });
  } finally {
    fake.restore();
  }
  const { sources } = await collectRunCost(runDir);
  expect(sources.map(s => [s.attempt, s.source, s.cost_usd])).toEqual([
    [2, "route.json", usd(TOKENS.r2)],
    [2, "triage.json", usd(TOKENS.t2)],
  ]);
});

// case: PRV-042
test("standalone runTriage stamps job_attempt into collectRunCost", async () => {
  const dir = await workDir();
  const runDir = join(dir, "run");
  await mkdir(runDir, { recursive: true });
  const fake = installFake({ triageTokens: TOKENS.standalone, routeTokens: 1, criticalBehavior: 0.01 });
  try {
    await runTriage({ diff: PATCH, repo: repoCfg, cfg: cfg(dir), runDir, jobAttempt: 2 });
  } finally {
    fake.restore();
  }
  expect(fake.calls.map(c => c.kind)).toEqual(["triage"]);
  const { sources } = await collectRunCost(runDir);
  expect(sources).toEqual([
    expect.objectContaining({ source: "triage.json", attempt: 2, cost_usd: usd(TOKENS.standalone), cost_known: true }),
  ]);
});

test("stages.triage.enabled = false skips runTriage and proceeds directly to route", async () => {
  const dir = await workDir();
  const { runDir, headDir, diffPath, config } = await layout(dir);
  config.stages!.triage = { ...config.stages!.triage!, enabled: false };
  const fake = installFake({ triageTokens: TOKENS.t1, routeTokens: TOKENS.r1, criticalBehavior: 0.95 });
  try {
    await throughRoute({ cfg: config, repo: repoCfg, runDir, headDir, diffPath, attempt: 1 });
  } finally {
    fake.restore();
  }
  expect(fake.calls.map(c => c.kind)).toEqual(["route"]);
  expect(await Bun.file(join(runDir, "triage.json")).exists()).toBe(false);
  const { sources } = await collectRunCost(runDir);
  expect(sources.map(s => [s.attempt, s.source, s.cost_usd])).toEqual([[1, "route.json", usd(TOKENS.r1)]]);
});
