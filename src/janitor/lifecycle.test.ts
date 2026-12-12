import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dashboardJobs } from "../dashboard/index.ts";
import type { GitHubClient } from "../github/client.ts";
import { ROOT } from "../lib/config.ts";
import type { GlobalConfig, Job, PullRequestInfo, RepoConfig, Review } from "../lib/types.ts";
import { runGit } from "../prepare/mirror.ts";
import { QueueStore } from "../queue/store.ts";
import { Worker } from "../worker.ts";
import { cleanupJobScratch, readEvalSummary, runJanitor, waitScratchGate, withScratchGate } from "./index.ts";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const REPO = "acme/demo";
const NOW = new Date("2026-10-23T12:00:00.000Z");
const OVER_7 = new Date(NOW.getTime() - (7 * 86400 + 3600) * 1000);
const UNDER_7 = new Date(NOW.getTime() - (7 * 86400 - 3600) * 1000);
const OVER_24 = new Date(NOW.getTime() - (24 * 3600 + 60) * 1000);
const UNDER_24 = new Date(NOW.getTime() - (24 * 3600 - 60) * 1000);

const temps: string[] = [];
afterEach(async () => {
  await Promise.all(temps.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

function cfg(work_dir: string): GlobalConfig {
  return {
    root: ROOT,
    mode: "shadow",
    work_dir,
    state_db: join(work_dir, "state.db"),
    omp: { binary: "omp", profile: "review", v2_profile: "flux-review", coordinator_model: "x/y", coordinator_thinking: null },
    infisical: { project_id: "x", env: "prod", path: "/flux-review", anthropic_key_env: "A", github_app_id_env: "C", github_app_private_key_env: "D" },
    concurrency: 2,
    omp_process_limit: 14,
    poll_interval_s: 60,
    coordinator_timeout_min: 30,
    retention: { run_days: 7, work_size_cap_gb: 20, abandon_hours: 24 },
    pipeline: "v2",
  };
}

function repo(name: string): RepoConfig {
  return { name, pack: "go", base_branches: ["main"], clone_url: "git://example", max_inline: 15, gitleaks_config: null, deny_paths: [], lanes: {} };
}

async function world(): Promise<{ work: string; config: GlobalConfig; queue: QueueStore }> {
  const work = join(tmpdir(), `flux-cln-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  temps.push(work);
  await mkdir(work, { recursive: true });
  return { work, config: cfg(work), queue: new QueueStore(":memory:", 2) };
}

function prInfo(over: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return {
    repo: REPO, number: 1, title: "t", body: "", author: "a", draft: false, closed: false,
    base_ref: "main", head_ref: "feature", base_sha: BASE, head_sha: HEAD, created_at: NOW.toISOString(), updated_at: NOW.toISOString(),
    html_url: "https://github.com/acme/demo/pull/1",
    ...over,
  };
}

function stubGitHub(over: Partial<GitHubClient> = {}): GitHubClient {
  return {
    getPull: async () => prInfo(),
    isAncestor: async () => true,
    listCheckRunsForRef: async () => [],
    listPullReviewComments: async () => [],
    listPullReviews: async () => [],
    auth: { installationToken: async () => "tok", apiBase: "https://example.invalid" },
    ...over,
  } as GitHubClient;
}

async function driveRecover(config: GlobalConfig, queue: QueueStore, gh: GitHubClient = stubGitHub()): Promise<string[]> {
  const logs: string[] = [];
  const worker = new Worker({ cfg: config, repos: new Map([[REPO, repo(REPO)]]), queue, gh, log: m => logs.push(m) });
  worker.recover(new AbortController().signal);
  await worker.drain();
  return logs;
}

async function seedValidReviewing(work: string, job: Job): Promise<void> {
  const run = join(work, "runs", job.id);
  await mkdir(join(run, "tree"), { recursive: true });
  await mkdir(join(work, "checkouts", job.id), { recursive: true });
  await mkdir(join(work, "sessions", job.id), { recursive: true });
  await writeFile(join(run, "tree", "app.ts"), "const v1 = 1;\n");
  await writeFile(join(run, "orchestrator.j1.p1.b1.a1.jsonl"), "{}\n");
  await writeFile(join(run, "review.json"), JSON.stringify({
    schema_version: 1, job_id: job.id, head_sha: job.head_sha, walkthrough: ["Walkthrough."],
    lanes: [{ id: "core", status: "completed", raw_findings: 1 }],
    findings: [{
      priority: "P2", category: "correctness", file: "app.ts", line: 1, title: "A finding",
      body: "Body.", fix: "Fix.", evidence: "const v1 = 1;", agent_prompt: "p", lanes: ["core"],
    }],
    dropped: [],
  }));
  await writeFile(join(run, "manifest.json"), JSON.stringify({
    schema_version: 1, job_id: job.id, repo: job.repo, pr: job.pr, head_sha: job.head_sha, base_sha: BASE, base_ref: "main",
    created_at: NOW.toISOString(), max_inline: 15,
    lanes: [{ id: "core", lane: "core", status: "run", agent: "lane-trusted", model: "openai-codex/gpt-6-luna", task_agent: "lane-trusted--core--gpt-6-luna--max", task: "Review.", packet: "lanes/core.md", output_schema: "schemas/findings.schema.json", redacted: false, matched_files: ["app.ts"] }],
  }));
  await writeFile(join(run, "diff-hunks.json"), JSON.stringify({ "app.ts": [[1, 2]] }));
  await writeFile(join(work, "checkouts", job.id, "t"), "checkout");
}


function reviewOf(job: Job, title = "A finding"): Review {
  return {
    schema_version: 1,
    job_id: job.id,
    head_sha: job.head_sha,
    walkthrough: ["Walkthrough."],
    lanes: [],
    findings: [{
      priority: "P2", category: "correctness", file: "app.ts", line: 1, title,
      body: "Body.", fix: "Fix.", evidence: "e", agent_prompt: "p", lanes: ["core"],
    }],
    dropped: [],
  };
}

async function seedScratch(work: string, job: Pick<Job, "id" | "repo">): Promise<string> {
  const run = join(work, "runs", job.id);
  await mkdir(join(run, "tree"), { recursive: true });
  await mkdir(join(run, "packets"), { recursive: true });
  await mkdir(join(work, "checkouts", job.id), { recursive: true });
  await mkdir(join(work, "sessions", job.id), { recursive: true });
  await writeFile(join(run, "tree", "x.ts"), "src");
  await writeFile(join(run, "packets", "p.md"), "packet");
  await writeFile(join(run, "diff.patch"), "patch");
  await writeFile(join(run, "orchestrator.j1.p1.b1.a1.jsonl"), "{}\n");
  await writeFile(join(run, "review.json"), `${JSON.stringify(reviewOf({ ...job, head_sha: HEAD } as Job))}\n`);
  await writeFile(join(run, "manifest.json"), `${JSON.stringify({ schema_version: 1, job_id: job.id, repo: job.repo })}\n`);
  await writeFile(join(work, "checkouts", job.id, "t"), "checkout");
  await writeFile(join(work, "sessions", job.id, "s.jsonl"), "{}");
  return run;
}

function scratchGone(work: string, id: string): void {
  expect(existsSync(join(work, "runs", id, "tree"))).toBe(false);
  expect(existsSync(join(work, "runs", id, "packets"))).toBe(false);
  expect(existsSync(join(work, "runs", id, "diff.patch"))).toBe(false);
  expect(existsSync(join(work, "checkouts", id))).toBe(false);
  expect(existsSync(join(work, "sessions", id))).toBe(false);
}

function remainderKept(work: string, id: string): void {
  expect(existsSync(join(work, "runs", id, "review.json"))).toBe(true);
  expect(existsSync(join(work, "runs", id, "manifest.json"))).toBe(true);
  expect(existsSync(join(work, "runs", id, "orchestrator.j1.p1.b1.a1.jsonl"))).toBe(true);
}

function enqueuePr(queue: QueueStore): Job {
  return queue.enqueue({ repo: REPO, pr: 1, head_sha: HEAD, base_sha: BASE, base_ref: "main" }).job;
}

function toReviewing(queue: QueueStore, id: string): void {
  queue.transition(id, "preparing");
  queue.transition(id, "reviewing");
}

function recordCost(queue: QueueStore, id: string, usd = 0.25): void {
  const attempt = queue.get(id)?.attempt ?? 1;
  queue.recordRunUsage(id, Math.max(1, attempt), {
    complete: true,
    sources: [{
      source: "triage.json", invocation: `triage.j${Math.max(1, attempt)}`, attempt: Math.max(1, attempt),
      cost_usd: usd, cost_known: true, input_tokens: 10, output_tokens: 4, cache_tokens: 0,
    }],
  });
}

function recordPosted(queue: QueueStore, id: string): void {
  queue.setPublication(id, "posted");
  queue.recordPosted({
    job_id: id, review_id: 11, commit_sha: HEAD,
    inline_comment_ids: [], extra_comment_ids: [], completion_comment_id: 99,
  });
}

function age(queue: QueueStore, id: string, when: Date): void {
  queue.db.run("UPDATE jobs SET updated_at = ? WHERE id = ?", [when.toISOString(), id]);
}

async function bareMirror(work: string, name: string): Promise<string> {
  const dir = join(work, "mirrors", `${name}.git`);
  await mkdir(join(dir, ".."), { recursive: true });
  await runGit(["init", "--bare", dir]);
  return dir;
}

// case: CLN-001
test("posting a review immediately frees its checkout and scratch", async () => {
  const { work, config, queue } = await world();
  const job = enqueuePr(queue);
  toReviewing(queue, job.id);
  await seedValidReviewing(work, queue.get(job.id)!);
  recordCost(queue, job.id);
  const logs = await driveRecover(config, queue);
  expect(queue.get(job.id)?.state, logs.join("\n")).toBe("completed");
  recordPosted(queue, job.id);
  scratchGone(work, job.id);
  remainderKept(work, job.id);
  expect(queue.postedForJob(job.id)?.review_id).toBe(11);
  expect(queue.runUsage(job.id).some(r => r.cost_usd === 0.25)).toBe(true);
  expect(await readEvalSummary(work, job.id)).toMatchObject({ job_id: job.id, state: "completed" });
});


// case: CLN-002
test("a failed review immediately frees its checkout and scratch", async () => {
  const { work, config, queue } = await world();
  const job = enqueuePr(queue);
  await seedScratch(work, job);
  queue.transition(job.id, "preparing");
  recordCost(queue, job.id, 0.1);
  const logs = await driveRecover(config, queue);
  expect(queue.get(job.id)?.state, logs.join("\n")).toBe("failed");
  scratchGone(work, job.id);
  remainderKept(work, job.id);
  expect(queue.runUsage(job.id).some(r => r.cost_usd === 0.1)).toBe(true);
});



// case: CLN-003
test("a stuck review with no live worker is abandoned after 24 hours", async () => {
  const { work, config, queue } = await world();
  const job = enqueuePr(queue);
  await seedScratch(work, job);
  toReviewing(queue, job.id);
  age(queue, job.id, OVER_24);
  const report = await runJanitor(config, { queue, inflightJobIds: [], repos: new Map(), now: NOW });
  expect(report.abandoned).toContain(job.id);
  expect(queue.get(job.id)).toMatchObject({ state: "failed", reason: "abandoned" });
  scratchGone(work, job.id);
  remainderKept(work, job.id);
});

// case: CLN-004
test("after 7 days, posted run data is gone and unposted compact remains stay", async () => {
  const { work, config, queue } = await world();
  const posted = enqueuePr(queue);
  toReviewing(queue, posted.id);
  queue.complete(posted.id, { schema_version: 1, review: reviewOf(queue.get(posted.id)!), summary_markdown: "s", completed_at: OVER_7.toISOString() });
  recordPosted(queue, posted.id);
  await seedScratch(work, posted);
  await cleanupJobScratch(config, queue.get(posted.id)!, queue);
  age(queue, posted.id, OVER_7);

  const failed = queue.enqueue({ repo: REPO, pr: 2, head_sha: "c".repeat(40), base_sha: BASE, base_ref: "main" }).job;
  queue.transition(failed.id, "preparing");
  queue.transition(failed.id, "failed", "error");
  await seedScratch(work, failed);
  await cleanupJobScratch(config, queue.get(failed.id)!, queue);
  age(queue, failed.id, OVER_7);

  const pre = queue.enqueuePrePr({ repo: REPO, head_sha: HEAD, base_sha: BASE, base_ref: "main", title: "pre", force: true }, 20);
  if ("busy" in pre) throw new Error("busy");
  toReviewing(queue, pre.job.id);
  queue.complete(pre.job.id, { schema_version: 1, review: reviewOf(queue.get(pre.job.id)!), summary_markdown: "s", completed_at: OVER_7.toISOString() });
  await seedScratch(work, pre.job);
  await cleanupJobScratch(config, queue.get(pre.job.id)!, queue);
  age(queue, pre.job.id, OVER_7);

  const abandoned = queue.enqueue({ repo: REPO, pr: 3, head_sha: "d".repeat(40), base_sha: BASE, base_ref: "main" }).job;
  queue.transition(abandoned.id, "preparing");
  queue.transition(abandoned.id, "failed", "abandoned");
  await seedScratch(work, abandoned);
  await cleanupJobScratch(config, queue.get(abandoned.id)!, queue);
  age(queue, abandoned.id, OVER_7);

  const report = await runJanitor(config, { queue, inflightJobIds: [], repos: new Map(), now: NOW });
  expect(report.prunedRuns).toContain(posted.id);
  expect(existsSync(join(work, "runs", posted.id))).toBe(false);
  remainderKept(work, failed.id);
  remainderKept(work, pre.job.id);
  remainderKept(work, abandoned.id);
});

// case: CLN-005
test("repository caches stay until the repository is gone", async () => {
  const { work, config, queue } = await world();
  const keep = await bareMirror(work, "acme/keep");
  const gone = await bareMirror(work, "acme/gone");
  const report = await runJanitor(config, {
    queue, inflightJobIds: [], now: NOW,
    repos: new Map([["acme/keep", repo("acme/keep")]]),
  });
  expect(report.gcMirrors.some(p => p.endsWith("acme/keep.git") || p === keep)).toBe(true);
  expect(existsSync(keep)).toBe(true);
  expect(report.deletedMirrors.some(p => p === gone || p.endsWith("acme/gone.git"))).toBe(true);
  expect(existsSync(gone)).toBe(false);
});

// case: CLN-006
test("a compact eval summary outlives the scratch", async () => {
  const { work, config, queue } = await world();
  const job = enqueuePr(queue);
  await seedScratch(work, job);
  toReviewing(queue, job.id);
  queue.complete(job.id, { schema_version: 1, review: reviewOf(queue.get(job.id)!), summary_markdown: "s", completed_at: NOW.toISOString() });
  await cleanupJobScratch(config, queue.get(job.id)!, queue);
  scratchGone(work, job.id);
  const summary = await readEvalSummary(work, job.id);
  expect(summary?.findings[0]?.title).toBe("A finding");
  expect(Buffer.byteLength(JSON.stringify(summary), "utf8")).toBeLessThan(100_000);
});

// case: CLN-007
test("a stuck review under 24 hours is not abandoned", async () => {
  const { work, config, queue } = await world();
  const job = enqueuePr(queue);
  await seedScratch(work, job);
  toReviewing(queue, job.id);
  age(queue, job.id, UNDER_24);
  const report = await runJanitor(config, { queue, inflightJobIds: [], repos: new Map(), now: NOW });
  expect(report.abandoned).not.toContain(job.id);
  expect(queue.get(job.id)?.state).toBe("reviewing");
  expect(existsSync(join(work, "runs", job.id, "tree"))).toBe(true);
});

// case: CLN-008
test("a finished pre-PR review frees scratch and keeps the stored result", async () => {
  const { work, config, queue } = await world();
  const enq = queue.enqueuePrePr({ repo: REPO, head_sha: HEAD, base_sha: BASE, base_ref: "main", title: "pre" }, 20);
  if ("busy" in enq) throw new Error("busy");
  await seedScratch(work, enq.job);
  toReviewing(queue, enq.job.id);
  queue.complete(enq.job.id, { schema_version: 1, review: reviewOf(queue.get(enq.job.id)!), summary_markdown: "## pre\n", completed_at: NOW.toISOString() });
  await cleanupJobScratch(config, queue.get(enq.job.id)!, queue);
  scratchGone(work, enq.job.id);
  remainderKept(work, enq.job.id);
  expect(queue.resultFor(enq.job.id)?.review.findings[0]?.title).toBe("A finding");
});

// case: CLN-009
test("a skipped or unavailable job frees its checkout and scratch", async () => {
  const { work, config, queue } = await world();
  const skipped = enqueuePr(queue);
  await seedScratch(work, skipped);
  const logs: string[] = [];
  const worker = new Worker({
    cfg: config, repos: new Map([[REPO, repo(REPO)]]), queue,
    gh: stubGitHub({ getPull: async () => prInfo({ draft: true }) }),
    log: m => logs.push(m),
  });
  expect(worker.dispatch(new AbortController().signal)).toBe(1);
  await worker.drain();
  expect(queue.get(skipped.id)?.state, logs.join("\n")).toBe("skipped");
  scratchGone(work, skipped.id);
  remainderKept(work, skipped.id);

  const unavailable = queue.enqueue({ repo: REPO, pr: 9, head_sha: "e".repeat(40), base_sha: BASE, base_ref: "main" }).job;
  await seedScratch(work, unavailable);
  queue.db.run("UPDATE jobs SET state = 'unavailable', reason = 'legacy-result-unavailable' WHERE id = ?", [unavailable.id]);
  await cleanupJobScratch(config, queue.get(unavailable.id)!, queue);
  scratchGone(work, unavailable.id);
  remainderKept(work, unavailable.id);
});


// case: CLN-010
test("posted run data just under 7 days old is kept", async () => {
  const { work, config, queue } = await world();
  const job = enqueuePr(queue);
  toReviewing(queue, job.id);
  queue.complete(job.id, { schema_version: 1, review: reviewOf(queue.get(job.id)!), summary_markdown: "s", completed_at: UNDER_7.toISOString() });
  recordPosted(queue, job.id);
  await seedScratch(work, job);
  await cleanupJobScratch(config, queue.get(job.id)!, queue);
  age(queue, job.id, UNDER_7);
  const report = await runJanitor(config, { queue, inflightJobIds: [], repos: new Map(), now: NOW });
  expect(report.prunedRuns).not.toContain(job.id);
  remainderKept(work, job.id);
});

// case: CLN-011
test("posted run data just over 7 days old is removed", async () => {
  const { work, config, queue } = await world();
  const job = enqueuePr(queue);
  toReviewing(queue, job.id);
  queue.complete(job.id, { schema_version: 1, review: reviewOf(queue.get(job.id)!), summary_markdown: "s", completed_at: OVER_7.toISOString() });
  recordPosted(queue, job.id);
  recordCost(queue, job.id);
  await seedScratch(work, job);
  await cleanupJobScratch(config, queue.get(job.id)!, queue);
  age(queue, job.id, OVER_7);
  const report = await runJanitor(config, { queue, inflightJobIds: [], repos: new Map(), now: NOW });
  expect(report.prunedRuns).toContain(job.id);
  expect(existsSync(join(work, "runs", job.id))).toBe(false);
  expect(queue.postedForJob(job.id)?.review_id).toBe(11);
  expect(await readEvalSummary(work, job.id)).toMatchObject({ job_id: job.id });
  expect(queue.runUsage(job.id)[0]?.cost_usd).toBe(0.25);
});

// case: CLN-012
test("never-posted compact run data stays after 7 days", async () => {
  const { work, config, queue } = await world();
  const job = enqueuePr(queue);
  queue.transition(job.id, "preparing");
  queue.transition(job.id, "failed", "error");
  await seedScratch(work, job);
  await cleanupJobScratch(config, queue.get(job.id)!, queue);
  age(queue, job.id, OVER_7);
  const report = await runJanitor(config, { queue, inflightJobIds: [], repos: new Map(), now: NOW });
  expect(report.prunedRuns).not.toContain(job.id);
  remainderKept(work, job.id);
});

// case: CLN-013
test("run data with no review job is removed after 7 days", async () => {
  const { work, config, queue } = await world();
  const orphan = join(work, "runs", "orphan-job");
  await mkdir(orphan, { recursive: true });
  await writeFile(join(orphan, "review.json"), "{}");
  await utimes(orphan, OVER_7, OVER_7);
  const report = await runJanitor(config, { queue, inflightJobIds: [], repos: new Map(), now: NOW });
  expect(report.prunedRuns).toContain("orphan-job");
  expect(existsSync(orphan)).toBe(false);
});

// case: CLN-014
test("cleanup leaves an active job's checkout and run data alone", async () => {
  const { work, config, queue } = await world();
  const job = enqueuePr(queue);
  await seedScratch(work, job);
  toReviewing(queue, job.id);
  age(queue, job.id, OVER_24);
  await cleanupJobScratch(config, queue.get(job.id)!, queue);
  expect(existsSync(join(work, "runs", job.id, "tree"))).toBe(true);
  const report = await runJanitor(config, { queue, inflightJobIds: [job.id], repos: new Map(), now: NOW });
  expect(report.abandoned).not.toContain(job.id);
  expect(report.prunedRuns).not.toContain(job.id);
  expect(queue.get(job.id)?.state).toBe("reviewing");
  expect(existsSync(join(work, "runs", job.id, "tree"))).toBe(true);
  expect(existsSync(join(work, "runs", job.id, "packets"))).toBe(true);
});


// case: CLN-015
test("a configured repository's cache is pruned and kept", async () => {
  const { work, config, queue } = await world();
  const keep = await bareMirror(work, "acme/keep");
  const report = await runJanitor(config, {
    queue, inflightJobIds: [], now: NOW,
    repos: new Map([["acme/keep", repo("acme/keep")]]),
  });
  expect(report.gcMirrors.some(p => p === keep || p.endsWith("acme/keep.git"))).toBe(true);
  expect(report.deletedMirrors).toEqual([]);
  expect(existsSync(keep)).toBe(true);
});

// case: CLN-016
test("a failed job retried by mention still runs after scratch was removed", async () => {
  const { work, config, queue } = await world();
  const job = enqueuePr(queue);
  await seedScratch(work, job);
  queue.transition(job.id, "preparing");
  recordCost(queue, job.id, 0.1);
  queue.transition(job.id, "failed", "error");
  await cleanupJobScratch(config, queue.get(job.id)!, queue);
  scratchGone(work, job.id);
  remainderKept(work, job.id);
  const retried = queue.requeue(job.id, null, true);
  expect(retried.state).toBe("queued");
  const run = join(work, "runs", job.id);
  await mkdir(join(run, "tree"), { recursive: true });
  await writeFile(join(run, "tree", "fresh.ts"), "ok");
  expect(existsSync(join(run, "tree", "fresh.ts"))).toBe(true);
  expect(queue.runUsage(job.id)[0]?.cost_usd).toBe(0.1);
});

// case: CLN-016
test("janitor does not delete a requeued job's new tree using a stale final snapshot", async () => {
  const { work, config, queue } = await world();
  const job = enqueuePr(queue);
  await seedScratch(work, job);
  queue.transition(job.id, "preparing");
  queue.transition(job.id, "failed", "error");
  const stale = { ...queue.get(job.id)! };
  queue.requeue(job.id, null, true);
  const run = join(work, "runs", job.id);
  await mkdir(join(run, "tree"), { recursive: true });
  await writeFile(join(run, "tree", "fresh.ts"), "ok");
  await mkdir(join(work, "checkouts", job.id), { recursive: true });
  await writeFile(join(work, "checkouts", job.id, "fresh"), "c");
  await cleanupJobScratch(config, stale, queue);
  expect(existsSync(join(run, "tree", "fresh.ts"))).toBe(true);
  const realAll = queue.allJobs.bind(queue);
  spyOn(queue, "allJobs").mockImplementation(() => realAll().map(j => j.id === job.id ? stale : j));
  await runJanitor(config, { queue, inflightJobIds: [], repos: new Map(), now: NOW });
  expect(queue.get(job.id)?.state).toBe("queued");
  expect(existsSync(join(run, "tree", "fresh.ts"))).toBe(true);
  expect(existsSync(join(work, "checkouts", job.id, "fresh"))).toBe(true);
});

// case: CLN-016
test("prepare waits for an in-flight scratch delete before creating a new tree", async () => {
  const { work, queue } = await world();
  const job = enqueuePr(queue);
  await seedScratch(work, job);
  queue.transition(job.id, "preparing");
  queue.transition(job.id, "failed", "error");
  const tree = join(work, "runs", job.id, "tree");
  const fresh = join(tree, "fresh.ts");

  let release!: () => void;
  const blocked = new Promise<void>(r => { release = r; });
  const deleting = withScratchGate(job.id, async () => {
    await blocked;
    await rm(tree, { recursive: true, force: true });
  });

  queue.requeue(job.id, null, true);
  const preparing = (async () => {
    await waitScratchGate(job.id);
    await mkdir(tree, { recursive: true });
    await writeFile(fresh, "ok");
  })();

  // No-op waitScratchGate creates the tree before delete; the real gate blocks until release.
  // Fake timers cannot stand in: this is a promise/IO race, not a scheduled timeout.
  const deadline = Date.now() + 50;
  while (!existsSync(fresh) && Date.now() < deadline) await Bun.sleep(1);
  release();
  await deleting;
  await preparing;
  expect(existsSync(fresh)).toBe(true);
});



// case: CLN-017
test("the dashboard still shows the result and cost after scratch is gone", async () => {
  const { work, config, queue } = await world();
  const job = enqueuePr(queue);
  await seedScratch(work, job);
  toReviewing(queue, job.id);
  queue.complete(job.id, { schema_version: 1, review: reviewOf(queue.get(job.id)!), summary_markdown: "## Review\n", completed_at: NOW.toISOString() });
  recordPosted(queue, job.id);
  recordCost(queue, job.id, 0.4);
  await cleanupJobScratch(config, queue.get(job.id)!, queue);
  scratchGone(work, job.id);
  const rows = await dashboardJobs(queue, work);
  const row = rows.find(r => r.id === job.id);
  expect(row?.has_result).toBe(true);
  expect(row?.cost_usd).toBeCloseTo(0.4, 10);
  expect(row?.publication).toBe("posted");
});

// case: CLN-019
test("scratch is removed only after kept records are saved", async () => {
  const { work, config, queue } = await world();
  const job = enqueuePr(queue);
  const run = await seedScratch(work, job);
  toReviewing(queue, job.id);
  queue.complete(job.id, { schema_version: 1, review: reviewOf(queue.get(job.id)!), summary_markdown: "s", completed_at: NOW.toISOString() });
  recordPosted(queue, job.id);
  recordCost(queue, job.id);
  expect(existsSync(join(run, "tree"))).toBe(true);
  expect(queue.postedForJob(job.id)).not.toBeNull();
  expect(queue.runUsage(job.id).length).toBeGreaterThan(0);
  expect(await readEvalSummary(work, job.id)).toBeNull();
  await cleanupJobScratch(config, queue.get(job.id)!, queue);
  expect(await readEvalSummary(work, job.id)).toMatchObject({ job_id: job.id });
  scratchGone(work, job.id);
});

// case: CLN-020
test("run data with no review job is kept inside 7 days", async () => {
  const { work, config, queue } = await world();
  const orphan = join(work, "runs", "fresh-orphan");
  await mkdir(orphan, { recursive: true });
  await writeFile(join(orphan, "review.json"), "{}");
  await utimes(orphan, UNDER_7, UNDER_7);
  const report = await runJanitor(config, { queue, inflightJobIds: [], repos: new Map(), now: NOW });
  expect(report.prunedRuns).not.toContain("fresh-orphan");
  expect(existsSync(orphan)).toBe(true);
});

// case: CLN-021
test("a cache stays while an active job still needs it after the repository is removed", async () => {
  const { work, config, queue } = await world();
  const gone = await bareMirror(work, "acme/gone");
  const job = queue.enqueue({ repo: "acme/gone", pr: 1, head_sha: HEAD, base_sha: BASE, base_ref: "main" }).job;
  toReviewing(queue, job.id);
  const report = await runJanitor(config, {
    queue, inflightJobIds: [job.id], now: NOW, repos: new Map(),
  });
  expect(report.deletedMirrors).toEqual([]);
  expect(existsSync(gone)).toBe(true);
});
