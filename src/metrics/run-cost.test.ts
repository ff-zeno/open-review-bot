import { afterEach, expect, spyOn, test } from "bun:test";
import * as fsp from "node:fs/promises";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dashboardJobs } from "../dashboard/index.ts";
import type { GitHubClient } from "../github/client.ts";
import { runDir } from "../lib/config.ts";
import type { GlobalConfig } from "../lib/types.ts";
import { QueueStore } from "../queue/store.ts";
import { Worker } from "../worker.ts";
import type { TriageResult } from "../triage/index.ts";
import { collectRunCost, spendOf, sumSpend } from "./run-cost.ts";
import { summarizeProviderCosts } from "./provider-costs.ts";

const repo = "acme/example-service";
const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});

async function workDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "run-cost-"));
  roots.push(dir);
  return dir;
}

function cfg(work_dir: string): GlobalConfig {
  return {
    root: "/repo",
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
  };
}

const end = (provider: string, total: number, input = 100, output = 10) =>
  JSON.stringify({ type: "message_end", message: { role: "assistant", provider, usage: { input, output, cacheRead: 5, cost: { total } } } });

/**
 * Files one v2 job attempt leaves, as the pipeline writes them: every finder call's try log stamped with the job
 * attempt plus the canonical copy a later attempt replays, and triage and route stamped with `job_attempt`.
 */
async function writeAttempt(dir: string, opts: { attempt?: number; finders?: Record<string, string>; finder?: string; triageUsd: number; routeUsd: number }): Promise<void> {
  const attempt = opts.attempt ?? 1;
  await mkdir(join(dir, "finders"), { recursive: true });
  const finders = { ...opts.finders, ...(opts.finder === undefined ? {} : { "p0~correctness": opts.finder }) };
  for (const [stem, log] of Object.entries(finders)) {
    await writeFile(join(dir, "finders", `${stem}.j${attempt}.a1.jsonl`), log);
    await writeFile(join(dir, "finders", `${stem}.jsonl`), log);
  }
  const counts = { code: 1, tests: 0, docs: 0, generated: 0, lockfile: 0 };
  const triage: TriageResult & { job_attempt: number } = {
    shape: "focused", selected: [], skipped: [], guardrails: [], shape_reasons: [], run_all_triggered: false, run_all_triggered_reason: null,
    ensemble: "standard", is_release: false,
    cost_usd: opts.triageUsd, mechanical_p: null, critical_behavior_p: null, job_attempt: attempt,
    facts: {
      base: "main", title: "t", conventional_type: null, files: counts, changed_lines: counts, added_lines: counts, removed_lines: counts,
      weighted_code_lines: 1, deletion_ratio: 0, sensitive_paths: [], mechanical_p: null, critical_behavior_p: null,
    },
  };
  await writeFile(join(dir, "triage.json"), JSON.stringify(triage));
  await writeFile(join(dir, "route.json"), JSON.stringify({ job_attempt: attempt, plan: { clusters: [] }, stats: { calls: 1, input_tokens: 40, output_tokens: 4, cost_usd: opts.routeUsd, errors: 0 } }));
}

test("collector bills metered logs, triage and route; subscription tokens stay off the billed total", async () => {
  const dir = await workDir();
  await writeAttempt(dir, { finder: [end("openrouter-flux", 0.25), end("openai-codex", 7), "not json"].join("\n"), triageUsd: 0.01, routeUsd: 0.02 });
  await mkdir(join(dir, "tree", "logs"), { recursive: true });
  await writeFile(join(dir, "tree", "logs", "fixture.jsonl"), end("anthropic-credits", 50));
  const { sources } = await collectRunCost(dir);
  expect(sources.map(s => s.source)).toEqual(["finders/p0~correctness.j1.a1.jsonl", "route.json", "triage.json"]);
  expect(sumSpend(sources).billed).toBeCloseTo(0.28, 10);
  expect(sources[0]).toMatchObject({ cost_usd: 0.25, subscription_cost_usd: 7, input_tokens: 200, output_tokens: 20, cache_tokens: 10, subscription_tokens: 115 });
  expect(await collectRunCost(join(dir, "missing"))).toEqual({ sources: [], complete: true });
});

// case: PRV-041
test("identical output from two paid calls counts twice; the canonical replay copy counts never", async () => {
  const dir = await workDir();
  const same = end("anthropic-credits", 0.5);
  await mkdir(join(dir, "finders"), { recursive: true });
  // One pass retried within the attempt, both tries returning the same bytes, plus its canonical copy.
  await writeFile(join(dir, "finders", "p0~correctness.j1.a1.jsonl"), same);
  await writeFile(join(dir, "finders", "p0~correctness.j1.a2.jsonl"), same);
  await writeFile(join(dir, "finders", "p0~correctness.jsonl"), same);
  // A different stage that happened to produce the same bytes.
  await writeFile(join(dir, "orchestrator.j1.p1.b1.a1.jsonl"), same);
  const { sources } = await collectRunCost(dir);
  expect(sources.map(s => s.invocation)).toEqual(["finders/p0~correctness.j1.a1.jsonl", "finders/p0~correctness.j1.a2.jsonl", "orchestrator.j1.p1.b1.a1.jsonl"]);
  expect(sources.reduce((sum, s) => sum + s.cost_usd, 0)).toBeCloseTo(1.5, 10);
});

// case: PRV-041
// case: PRV-042
test("a retry counts each attempt's own calls, keeps attempt 1 evidence, and never re-counts a replayed or leftover file", async () => {
  const dir = await workDir();
  const q = new QueueStore(":memory:", 2, () => new Date("2026-10-22T10:00:00.000Z"));
  const { job } = q.enqueue({ repo, pr: 7, head_sha: "aaaa1111bbbb2222", base_ref: "main" });
  expect(q.claimNext()?.attempt).toBe(1);
  const run = join(dir, job.id);
  const month = () => q.monthSpendUsd(new Date("2026-10-30T00:00:00.000Z"));

  await writeAttempt(run, { attempt: 1, finder: end("anthropic-credits", 1), triageUsd: 0.1, routeUsd: 0.2 });
  q.recordRunUsage(job.id, 1, await collectRunCost(run));
  q.recordRunUsage(job.id, 1, await collectRunCost(run)); // recovery or a second failure path records again
  expect(month()).toBeCloseTo(1.3, 10);

  q.transition(job.id, "failed", "error");
  q.requeue(job.id, null);
  expect(q.claimNext()?.attempt).toBe(2);
  // Attempt 2 replays the complete correctness log without calling, reruns triage and route at the same prices, and
  // calls a new security pass whose output is byte-identical to attempt 1's correctness log: a separate charge.
  await writeAttempt(run, { attempt: 2, finders: { "p0~security": end("anthropic-credits", 1) }, triageUsd: 0.1, routeUsd: 0.2 });
  q.recordRunUsage(job.id, 2, await collectRunCost(run));
  expect(month()).toBeCloseTo(1.3 + 1.3, 10);

  q.transition(job.id, "failed", "error");
  q.requeue(job.id, null);
  expect(q.claimNext()?.attempt).toBe(3);
  // Attempt 3 is interrupted before triage: every file in the run dir was paid for by attempts 1 and 2.
  q.recordRunUsage(job.id, 3, await collectRunCost(run));
  expect(month()).toBeCloseTo(2.6, 10);

  const rows = q.runUsage(job.id);
  expect(rows.filter(r => r.attempt === 1).map(r => r.source)).toEqual(["finders/p0~correctness.j1.a1.jsonl", "route.json", "triage.json"]);
  expect(rows.filter(r => r.attempt === 2).map(r => r.source)).toEqual(["finders/p0~security.j2.a1.jsonl", "route.json", "triage.json"]);
  expect(rows.filter(r => r.attempt === 3)).toEqual([]);
  expect(q.monthSpendUsd(new Date("2026-11-01T00:00:00.000Z"))).toBe(0);
});

// case: PRV-042
test("spend first recorded by a later attempt stays with the attempt that made the calls", async () => {
  const dir = await workDir();
  const q = new QueueStore(":memory:", 2, () => new Date("2026-10-22T10:00:00.000Z"));
  const { job } = q.enqueue({ repo, pr: 14, head_sha: "1212abab3434cdcd", base_ref: "main" });
  q.claimNext();
  const run = join(dir, job.id);
  // Attempt 1 spent money but its recording never happened.
  await writeAttempt(run, { attempt: 1, finder: end("anthropic-credits", 1), triageUsd: 0.1, routeUsd: 0.2 });
  q.transition(job.id, "failed", "error");
  q.requeue(job.id, null);
  expect(q.claimNext()?.attempt).toBe(2);
  q.recordRunUsage(job.id, 2, await collectRunCost(run));
  expect(q.runUsage(job.id).map(r => [r.source, r.attempt])).toEqual([
    ["finders/p0~correctness.j1.a1.jsonl", 1],
    ["route.json", 1],
    ["triage.json", 1],
  ]);
  // Attempt 2 then reruns triage and route at the same prices: new calls, new charges.
  await writeAttempt(run, { attempt: 2, triageUsd: 0.1, routeUsd: 0.2 });
  q.recordRunUsage(job.id, 2, await collectRunCost(run));
  expect(q.monthSpendUsd(new Date("2026-10-30T00:00:00.000Z"))).toBeCloseTo(1.6, 10);
});

// case: PRV-040
// case: PRV-044
// case: ACR-006
// case: PRV-045
test("an interrupted v2 attempt records partial spend without blocking new work", async () => {
  const dir = await workDir();
  const config = cfg(dir);
  const queue = new QueueStore(":memory:", 2);
  const { job } = queue.enqueue({ repo, pr: 8, head_sha: "cccc3333dddd4444", base_ref: "main" });
  queue.claimNext();
  await writeAttempt(runDir(config, job.id), { finder: end("openrouter-flux", 0.75), triageUsd: 0.2, routeUsd: 0.1 });
  const logs: string[] = [];
  const worker = new Worker({ cfg: config, repos: new Map(), queue, gh: {} as GitHubClient, log: m => logs.push(m) });

  const ac = new AbortController();
  worker.recover(ac.signal);
  await worker.drain();

  expect(queue.get(job.id)).toMatchObject({ state: "failed", reason: "interrupted" });
  expect(queue.monthSpendUsd(new Date())).toBeCloseTo(1.05, 10);
  // Work admitted before the limit was crossed keeps running; only queued work meets the existing skip rule.
  const running = queue.enqueue({ repo, pr: 10, head_sha: "1111aaaa2222bbbb", base_ref: "main" }).job;
  expect(queue.claimNext()?.id).toBe(running.id);
  const next = queue.enqueue({ repo, pr: 9, head_sha: "eeee5555ffff6666", base_ref: "main" }).job;
  expect(worker.dispatch(ac.signal)).toBe(1);
  expect(queue.get(next.id)?.state).not.toBe("skipped");
  await worker.drain();
  expect(queue.get(running.id)?.state).toBe("preparing");
});

// case: PRV-040
test("the worker's failure path records the spend a failed v2 attempt made", async () => {
  const dir = await workDir();
  const config = cfg(dir);
  const queue = new QueueStore(":memory:", 2);
  const { job } = queue.enqueue({ repo, pr: 12, head_sha: "abab1212cdcd3434", base_ref: "main" });
  // Spend already on disk when the attempt fails; the repo is not configured, so the attempt fails in the worker.
  await writeAttempt(runDir(config, job.id), { attempt: 1, finder: end("anthropic-credits", 0.6), triageUsd: 0.05, routeUsd: 0.05 });
  const worker = new Worker({ cfg: config, repos: new Map(), queue, gh: {} as GitHubClient, log: () => {} });
  expect(worker.dispatch(new AbortController().signal)).toBe(1);
  await worker.drain();

  expect(queue.get(job.id)).toMatchObject({ state: "failed", reason: "repo_not_configured", attempt: 1 });
  expect(queue.runUsage(job.id).map(r => [r.source, r.attempt])).toEqual([
    ["finders/p0~correctness.j1.a1.jsonl", 1],
    ["route.json", 1],
    ["triage.json", 1],
  ]);
  expect(queue.monthSpendUsd(new Date())).toBeCloseTo(0.7, 10);
});

// case: CRA-002
// case: CRA-004
test("the worker marks an attempt complete only when its collection succeeded", async () => {
  const dir = await workDir();
  const config = cfg(dir);
  const queue = new QueueStore(":memory:", 2);
  const cost = async (id: string) => (await dashboardJobs(queue, dir)).find(j => j.id === id)!.cost_usd;
  const late = (id: string) => writeFile(join(runDir(config, id), "late.j9.a1.jsonl"), end("anthropic-credits", 5));
  const logs: string[] = [];
  const worker = new Worker({ cfg: config, repos: new Map(), queue, gh: {} as GitHubClient, log: m => logs.push(m) });

  // An attempt that spent nothing is still fully recorded: later files in its run dir are never scanned.
  const empty = queue.enqueue({ repo, pr: 20, head_sha: "1212abab3434cdcd", base_ref: "main" }).job;
  queue.claimNext();
  await mkdir(runDir(config, empty.id), { recursive: true });
  worker.recover(new AbortController().signal);
  await worker.drain();
  expect(queue.get(empty.id)).toMatchObject({ state: "failed", reason: "interrupted" });
  await late(empty.id);
  expect(await cost(empty.id)).toBeNull();

  // One log is unreadable while recording: the readable spend reaches the budget, the attempt stays unmarked, and the
  // dashboard keeps scanning, so the missing log counts once it is readable again.
  const broken = queue.enqueue({ repo, pr: 21, head_sha: "5656abab7878cdcd", base_ref: "main" }).job;
  queue.claimNext();
  await writeAttempt(runDir(config, broken.id), { finder: end("anthropic-credits", 0.6), triageUsd: 0.05, routeUsd: 0.05 });
  const real = fsp.readFile;
  const rf = spyOn(fsp, "readFile").mockImplementation(((path: string, ...rest: unknown[]) =>
    String(path).endsWith("p0~correctness.j1.a1.jsonl")
      ? Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" }))
      : (real as (...a: unknown[]) => Promise<unknown>)(path, ...rest)) as typeof fsp.readFile);
  try {
    worker.recover(new AbortController().signal);
    await worker.drain();
  } finally { rf.mockRestore(); }
  expect(queue.get(broken.id)).toMatchObject({ state: "failed", reason: "interrupted" });
  expect(queue.runUsage(broken.id).map(r => r.source)).toEqual(["route.json", "triage.json"]);
  expect(queue.monthSpendUsd(new Date())).toBeCloseTo(0.1, 10);
  await late(broken.id);
  expect(await cost(broken.id)).toBeCloseTo(5.7, 10);
});

// case: ACR-006
// case: PRV-039
test("a completed pre-PR review records spend without blocking new work", async () => {
  const dir = await workDir();
  const config = cfg(dir);
  const queue = new QueueStore(":memory:", 2);
  const head = "a".repeat(40);
  const enq = queue.enqueuePrePr({ repo, head_sha: head, base_sha: "b".repeat(40), base_ref: "main", title: null }, 2);
  if ("busy" in enq) throw new Error("unexpected busy");
  const job = enq.job;
  queue.claimNext();
  queue.transition(job.id, "reviewing");
  const run = runDir(config, job.id);
  await writeAttempt(run, { attempt: 1, finder: end("anthropic-credits", 0.9), triageUsd: 0.05, routeUsd: 0.1 });
  await mkdir(join(run, "tree"), { recursive: true });
  await writeFile(join(run, "manifest.json"), JSON.stringify({
    schema_version: 1, job_id: job.id, repo, pr: null, head_sha: head, base_sha: "b".repeat(40), base_ref: "main",
    created_at: "2026-10-22T00:00:00.000Z", max_inline: 15, lanes: [{ id: "docs", lane: "docs", status: "skipped", skip_reason: "no files" }],
  }));
  await writeFile(join(run, "review.json"), JSON.stringify({
    schema_version: 1, job_id: job.id, head_sha: head, walkthrough: ["Nothing to review."],
    lanes: [{ id: "docs", status: "skipped", raw_findings: 0, reason: "no files" }], findings: [], dropped: [],
  }));
  await writeFile(join(run, "diff-hunks.json"), "{}");
  const logs: string[] = [];
  const worker = new Worker({ cfg: config, repos: new Map(), queue, gh: {} as GitHubClient, log: m => logs.push(m) });
  const ac = new AbortController();
  worker.recover(ac.signal); // re-attaches the reviewing job: validate, record spend, store the result
  await worker.drain();

  expect(queue.get(job.id)?.state, logs.join("\n")).toBe("completed");
  expect(queue.monthSpendUsd(new Date())).toBeCloseTo(1.05, 10);
  const next = queue.enqueue({ repo, pr: 13, head_sha: "cdcd3434efef5656", base_ref: "main" }).job;
  expect(worker.dispatch(ac.signal)).toBe(1);
  expect(queue.get(next.id)?.state).not.toBe("skipped");
  await worker.drain();
});

// case: PRV-043
test("spend a provider did not report marks the source cost-unknown and adds no invented amount", async () => {
  const dir = await workDir();
  const q = new QueueStore(":memory:", 2, () => new Date("2026-10-22T10:00:00.000Z"));
  const { job } = q.enqueue({ repo, pr: 11, head_sha: "9999aaaa8888bbbb", base_ref: "main" });
  q.claimNext();
  const run = join(dir, job.id);
  const unpriced = JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "openrouter-flux", usage: { input: 50, output: 5 } } });
  await writeAttempt(run, { finder: [end("anthropic-credits", 0.4), unpriced].join("\n"), triageUsd: 0.1, routeUsd: 0.2 });
  // A subscription-only log is not unknown spend; a log from an unrecognised provider is.
  await writeFile(join(run, "finders", "p1~style.jsonl"), end("openai-codex", 9));
  await writeFile(join(run, "finders", "p2~perf.jsonl"), end("mystery-provider", 3));
  await writeFile(join(run, "triage.json"), JSON.stringify({ shape: "focused" }));
  q.recordRunUsage(job.id, 1, await collectRunCost(run));

  const known = Object.fromEntries(q.runUsage(job.id).map(r => [r.source, r.cost_known]));
  expect(known).toEqual({
    "finders/p0~correctness.j1.a1.jsonl": false,
    "finders/p1~style.jsonl": true,
    "finders/p2~perf.jsonl": false,
    "route.json": true,
    "triage.json": false,
  });
  // Only reported metered amounts count: 0.4 from the finder plus route's 0.2.
  expect(q.monthSpendUsd(new Date("2026-10-30T00:00:00.000Z"))).toBeCloseTo(0.6, 10);
});

test("read-time classification treats finder-work claude-code rows as subscription and metered anthropic as billed", () => {
  expect(spendOf({ source: "finder-work/claude-code%2Fclaude-opus-5-5/frontier/p0~correctness.j1.a1.jsonl", cost_usd: 6.8273, input_tokens: 48, output_tokens: 42360, cache_tokens: 779845 })).toEqual({
    billed: 0, subscription: 6.8273, subscription_tokens: 48 + 42360 + 779845,
  });
  expect(spendOf({ source: "finder-work/openrouter-flux%2Fdeepseek%2Fdeepseek-v4.1-flash-1017/p0~x.j1.a1.jsonl", cost_usd: 0.1 }).billed).toBeCloseTo(0.1, 10);
  expect(spendOf({ source: "orchestrator.j1.p1.b1.a1.jsonl", cost_usd: 0.69 }).billed).toBeCloseTo(0.69, 10);
  expect(spendOf({ model: "xai-oauth/grok-4.6", cost_usd: 9.5 }).billed).toBe(0);
  expect(spendOf({ model: "claude-code/claude-haiku-5-5", cost_usd: 0.6 }).billed).toBe(0);
  expect(spendOf({ model: "anthropic/claude-haiku-5-5", cost_usd: 0.6 }).billed).toBeCloseTo(0.6, 10);
  expect(spendOf({ model: "openrouter-flux/z-ai/glm-5.3-flash", cost_usd: 0.48 }).billed).toBeCloseTo(0.48, 10);
});

test("a job with subscription anthropic usage plus billed usage shows and budgets only the billed amount", async () => {
  const dir = await workDir();
  const q = new QueueStore(":memory:", 2, () => new Date("2026-10-22T10:00:00.000Z"));
  const { job } = q.enqueue({ repo, pr: 21, head_sha: "abcd1234abcd1234", base_ref: "main" });
  q.claimNext();
  const run = join(dir, "runs", job.id);
  await writeAttempt(run, { finder: [end("claude-code", 7.21, 48, 100), end("openrouter-flux", 0.22)].join("\n"), triageUsd: 0.001, routeUsd: 0.001 });
  await writeFile(join(run, "orchestrator.j1.p1.b1.a1.jsonl"), end("anthropic-credits", 0.69));
  const shown = (await dashboardJobs(q, dir)).find(j => j.id === job.id)!;
  expect(shown.cost_usd).toBeCloseTo(0.912, 10);
  expect(shown.subscription_cost_usd).toBeCloseTo(7.21, 10);
  const collected = await collectRunCost(run);
  expect(sumSpend(collected.sources).billed).toBeCloseTo(0.912, 10);
  q.recordRunUsage(job.id, 1, collected);
  expect(q.monthSpendUsd(new Date("2026-10-30T00:00:00.000Z"))).toBeCloseTo(0.912, 10);
  q.upsertLaneRun({
    job_id: job.id, lane_id: "frontier", lane: "correctness", model: "claude-code/claude-opus-5-5",
    status: "completed", latency_ms: 1, input_tokens: 1, output_tokens: 1, cache_tokens: 0, cost_usd: 6.8, raw_findings: null,
  });
  expect(q.monthSpendUsd(new Date("2026-10-30T00:00:00.000Z"))).toBeCloseTo(0.912, 10);
  q.upsertLaneRun({
    job_id: job.id, lane_id: "glm", lane: "correctness", model: "openrouter-flux/z-ai/glm-5.3-flash",
    status: "completed", latency_ms: 1, input_tokens: 1, output_tokens: 1, cache_tokens: 0, cost_usd: 0.1, raw_findings: null,
  });
  expect(q.monthSpendUsd(new Date("2026-10-30T00:00:00.000Z"))).toBeCloseTo(1.012, 10);
});

// case: PILOT-001
test("Claude Code stream-json counts result usage once; mixed API and subscription split", async () => {
  const dir = await workDir();
  const usage = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 50, cache_creation_input_tokens: 25 };
  const init = (apiKeySource: string) => JSON.stringify({ type: "system", subtype: "init", apiKeySource });
  const assistant = JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-5-5", content: [{ type: "text", text: "ok" }] } });
  await mkdir(join(dir, "finders"), { recursive: true });
  await writeFile(join(dir, "finders", "sub.j1.a1.jsonl"), [
    init("none"),
    assistant,
    assistant,
    JSON.stringify({ type: "system", subtype: "status", status: "compacting" }),
    JSON.stringify({ type: "result", total_cost_usd: 1.5, usage }),
  ].join("\n"));
  await writeFile(join(dir, "finders", "api.j1.a1.jsonl"), [
    init("ANTHROPIC_API_KEY"),
    JSON.stringify({ type: "result", total_cost_usd: 0.42, usage, modelUsage: { "claude-haiku-5-5": {} } }),
  ].join("\n"));
  await writeFile(join(dir, "finders", "omp.j1.a1.jsonl"), end("openrouter-flux", 0.11));
  const collected = await collectRunCost(dir);
  const sub = collected.sources.find(s => s.source === "finders/sub.j1.a1.jsonl")!;
  const api = collected.sources.find(s => s.source === "finders/api.j1.a1.jsonl")!;
  expect(sub).toMatchObject({
    cost_usd: 0, input_tokens: 1000, output_tokens: 200, cache_tokens: 75, subscription_tokens: 1275,
  });
  expect(sub.provider_usage).toHaveLength(1);
  expect(sub.provider_usage?.[0]).toMatchObject({
    provider: "claude-code", model: "claude-sonnet-5-5", cost_basis: "subscription", cost_usd: 0, family: "ant",
    outcome: "success",
    input_tokens: 1000, output_tokens: 200, cache_read_tokens: 50, cache_write_tokens: 25, subscription_tokens: 1275,
  });
  expect(sub.subscription_cost_usd).toBe(1.5);
  expect(api.cost_usd).toBeCloseTo(0.42, 10);
  expect(api.subscription_tokens).toBe(0);
  expect(api.provider_usage?.[0]).toMatchObject({ provider: "anthropic", model: "claude-haiku-5-5", family: "ant" });
  const summary = summarizeProviderCosts(collected.sources);
  expect(summary.ant.cost_usd).toBeCloseTo(0.42, 10);
  expect(summary.ant.subscription_tokens).toBe(1275);
  expect(summary.anthropic_subscription_used).toBe(true);
  expect(sumSpend(collected.sources).billed).toBeCloseTo(0.53, 10);
  expect(sumSpend(collected.sources).subscription).toBe(1.5);

  const queue = new QueueStore(":memory:", 1);
  try {
    const { job } = queue.enqueue({ repo, pr: 1, head_sha: "abcd1234abcd1234", base_ref: "main" });
    queue.claimNext();
    queue.recordRunUsage(job.id, 1, collected);
    queue.recordRunUsage(job.id, 1, collected);
    const [row] = await dashboardJobs(queue, dir);
    expect(row?.cost_usd).toBeCloseTo(0.53, 10);
    expect(row?.subscription_cost_usd).toBe(1.5);
    expect(row?.subscription_tokens).toBe(1275);
    expect(row?.provider_costs?.ant.subscription_tokens).toBe(1275);
  } finally {
    queue.close();
  }
});

test("Claude Code records a failed API attempt and ignores unrelated result streams", async () => {
  const dir = await workDir();
  const result = JSON.stringify({ type: "result", is_error: true, total_cost_usd: 0.12, usage: { output_tokens: 25 } });
  await writeFile(join(dir, "verify.j1.a1.jsonl"), [
    JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet-5-5", apiKeySource: "ANTHROPIC_API_KEY" }),
    result, result,
  ].join("\n"));
  await writeFile(join(dir, "other.jsonl"), [
    JSON.stringify({ type: "system", subtype: "status", apiKeySource: "none" }),
    JSON.stringify({ type: "system", subtype: "init", apiKeySource: "unknown" }),
    result,
  ].join("\n"));
  const { sources } = await collectRunCost(dir);
  expect(sources.flatMap(s => s.provider_usage ?? [])).toMatchObject([
    { model: "claude-sonnet-5-5", provider: "anthropic", outcome: "failed", output_tokens: 25, cost_usd: 0.12 },
  ]);
  expect(sumSpend(sources)).toEqual({ billed: 0.12, subscription: 0, subscription_tokens: 0 });
});

test("Claude Code keeps the reported cost when a failed call has no token counts", async () => {
  const dir = await workDir();
  await writeFile(join(dir, "merge.j1.a1.jsonl"), [
    JSON.stringify({ type: "system", subtype: "init", apiKeySource: "none", model: "claude-sonnet-5-5" }),
    JSON.stringify({ type: "assistant", message: { content: [] } }),
    JSON.stringify({ type: "result", is_error: true, total_cost_usd: 0.09 }),
  ].join("\n"));
  const { sources } = await collectRunCost(dir);
  expect(sources[0]?.provider_usage).toMatchObject([
    { outcome: "failed", model: "claude-sonnet-5-5", subscription_tokens: 0, subscription_cost_usd: 0.09 },
  ]);
  expect(sumSpend(sources).billed).toBe(0);
});
