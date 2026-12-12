import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dashboardJobs } from "./dashboard/index.ts";
import type { GitHubClient } from "./github/client.ts";
import { runDir } from "./lib/config.ts";
import type { GlobalConfig, Job, Review, ReviewFinding } from "./lib/types.ts";
import { QueueStore, type StoredResult } from "./queue/store.ts";
import { Worker } from "./worker.ts";

// The worker's finalization path, driven through startup recovery of a job left in `reviewing` with its run
// directory on disk: validate the review, store the result with `completed`, then (pull requests only) publish.

const repo = "acme/demo";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});

function cfg(work_dir: string): GlobalConfig {
  return {
    root: "/repo", mode: "live", pipeline: "v2", work_dir, state_db: join(work_dir, "state.db"),
    omp: { binary: "omp", profile: "review", v2_profile: "flux-review", coordinator_model: "anthropic-credits/claude-opus-5-5", coordinator_thinking: "low" },
    infisical: { project_id: "p", env: "prod", path: "/flux-review", anthropic_key_env: "A", github_app_id_env: "B", github_app_private_key_env: "C" },
    concurrency: 2, omp_process_limit: 4, poll_interval_s: 60, coordinator_timeout_min: 30,
    retention: { run_days: 30, work_size_cap_gb: 20 },
  };
}

const finding = (n: number): ReviewFinding => ({
  priority: "P2", category: "correctness", file: "app.ts", line: n, title: `Finding number ${n}`,
  body: `Body ${n}.`, fix: `Fix ${n}.`, evidence: `const v${n} = ${n};`, agent_prompt: `Prompt ${n}.`, lanes: ["core"],
});

type Fixture = { config: GlobalConfig; queue: QueueStore; job: Job; run: string };

/** A job in `reviewing` whose run directory holds a manifest, a tree with evidence, and (optionally) review.json. */
async function reviewing(kind: "pre_pr" | "pull_request", review: ((job: Job) => unknown) | null, since_sha?: string): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "worker-result-"));
  roots.push(dir);
  const config = cfg(dir);
  const queue = new QueueStore(":memory:", 2);
  let job: Job;
  if (kind === "pre_pr") {
    const enq = queue.enqueuePrePr({ repo, head_sha: HEAD, base_sha: BASE, base_ref: "main", title: "Topic" }, 5);
    if ("busy" in enq) throw new Error("unexpected busy");
    job = enq.job;
  } else {
    job = queue.enqueue({ repo, pr: 7, head_sha: HEAD, base_ref: "main", since_sha }).job;
  }
  queue.claimNext();
  queue.transition(job.id, "reviewing");
  const run = runDir(config, job.id);
  await mkdir(join(run, "tree"), { recursive: true });
  await writeFile(join(run, "tree", "app.ts"), Array.from({ length: 30 }, (_, i) => `const v${i + 1} = ${i + 1};`).join("\n"));
  await writeFile(join(run, "manifest.json"), JSON.stringify({
    schema_version: 1, job_id: job.id, repo, pr: kind === "pre_pr" ? null : 7, head_sha: HEAD, base_sha: BASE, base_ref: "main",
    created_at: "2026-10-22T00:00:00.000Z", max_inline: 2,
    lanes: [{ id: "core", lane: "core", status: "run", agent: "lane-trusted", model: "openai-codex/gpt-6-luna", task_agent: "lane-trusted--core--gpt-6-luna--max", task: "Review.", packet: "lanes/core.md", output_schema: "schemas/findings.schema.json", redacted: false, matched_files: ["app.ts"] }],
  }));
  await writeFile(join(run, "diff-hunks.json"), JSON.stringify({ "app.ts": [[1, 2]] }));
  if (review) await writeFile(join(run, "review.json"), JSON.stringify(review(job)));
  return { config, queue, job, run };
}

const validReview = (findings: ReviewFinding[]) => (job: Job): Review => ({
  schema_version: 1, job_id: job.id, head_sha: HEAD, walkthrough: ["Walkthrough line."],
  lanes: [{ id: "core", status: "completed", raw_findings: findings.length }], findings, dropped: [],
});

/** Records every GitHub client access so a test can assert there were none, or fail one operation. */
function recordingGitHub(fail: Set<string> = new Set()): { gh: GitHubClient; calls: string[] } {
  const calls: string[] = [];
  const gh = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop !== "string" || prop === "then") return undefined;
      calls.push(prop);
      return async () => {
        if (fail.has(prop)) throw new Error(`GitHub ${prop} failed (HTTP 502)`);
        throw new Error(`unexpected GitHub call ${prop}`);
      };
    },
  }) as GitHubClient;
  return { gh, calls };
}

async function finalize(f: Fixture, gh: GitHubClient): Promise<string[]> {
  const logs: string[] = [];
  const worker = new Worker({ cfg: f.config, repos: new Map(), queue: f.queue, gh, log: m => logs.push(m) });
  worker.recover(new AbortController().signal);
  await worker.drain();
  return logs;
}

const resultRows = (q: QueueStore, id: string) =>
  (q.db.query("SELECT COUNT(*) AS n FROM review_results WHERE job_id = ?").get(id) as { n: number }).n;

// case: PRV-018
test("a review written before an interruption is never completed without its result, and recovery stores both together", async () => {
  const f = await reviewing("pre_pr", validReview([finding(1)]));
  // The process died after review.json was written and before completion: the job is not completed and holds no result.
  expect(f.queue.get(f.job.id)?.state).toBe("reviewing");
  expect(f.queue.resultFor(f.job.id)).toBeNull();
  expect(resultRows(f.queue, f.job.id)).toBe(0);
  // `completed` is reachable only through complete(), which writes the result in the same transaction.
  expect(() => f.queue.transition(f.job.id, "completed")).toThrow();

  const logs = await finalize(f, recordingGitHub().gh);
  expect(f.queue.get(f.job.id)?.state, logs.join("\n")).toBe("completed");
  expect(f.queue.resultFor(f.job.id)?.review.findings).toHaveLength(1);
  expect(resultRows(f.queue, f.job.id)).toBe(1);
});

test("incremental recovery preserves a five-item walkthrough and labels only the rendered markdown", async () => {
  const walkthrough = ["First area.", "Second area.", "Third area.", "Fourth area.", "Fifth area."];
  const f = await reviewing("pull_request", job => ({ ...validReview([finding(1)])(job), walkthrough }), BASE);
  const { gh } = recordingGitHub(new Set(["createReview"]));
  const logs = await finalize(f, gh);
  expect(f.queue.get(f.job.id), logs.join("\n")).toMatchObject({ state: "completed" });
  const result = f.queue.resultFor(f.job.id)!;
  expect(result.review.walkthrough).toEqual(walkthrough);
  expect(result.summary_markdown).toContain(`incremental review of ${BASE.slice(0, 7)}..${HEAD.slice(0, 7)}`);
  expect((JSON.parse(await readFile(join(f.run, "review.json"), "utf8")) as Review).walkthrough).toEqual(walkthrough);
  f.queue.close();
});

// case: PRV-019
test.each([
  ["head mismatch", (job: Job) => ({ ...validReview([finding(1)])(job), head_sha: "c".repeat(40) })],
  ["schema failure", (job: Job) => { const { walkthrough: _drop, ...rest } = validReview([finding(1)])(job); return rest; }],
  ["evidence not in the tree", (job: Job) => validReview([{ ...finding(1), evidence: "not in the file at all" }])(job)],
  ["no review written", null],
] as const)("an invalid pipeline output (%s) fails the job and exposes no result", async (_name, review) => {
  const f = await reviewing("pre_pr", review);
  const logs = await finalize(f, recordingGitHub().gh);
  expect(f.queue.get(f.job.id), logs.join("\n")).toMatchObject({ state: "failed", reason: "invalid_review" });
  expect(f.queue.resultFor(f.job.id)).toBeNull();
  expect(resultRows(f.queue, f.job.id)).toBe(0);
});

// case: PRV-021
test("the stored result keeps every finding, including summary-only ones beyond the inline limit, and the full summary", async () => {
  // max_inline is 2 and only lines 1-2 are in the diff, so findings 3-5 can only appear in the summary.
  const findings = [1, 2, 3, 4, 5].map(finding);
  const f = await reviewing("pre_pr", validReview(findings));
  // A rendering left over from earlier output must never be stored: finalization regenerates review.md.
  await writeFile(join(f.run, "review.md"), "STALE rendering naming a finding that no longer exists\n");
  const logs = await finalize(f, recordingGitHub().gh);
  const result = f.queue.resultFor(f.job.id);
  expect(result, logs.join("\n")).not.toBeNull();
  expect(result!.review.findings).toEqual(findings);
  expect(result!.summary_markdown).toBe(await readFile(join(f.run, "review.md"), "utf8"));
  for (const x of findings) expect(result!.summary_markdown).toContain(x.title);
  expect(result!.summary_markdown).not.toContain("STALE");
  expect(existsSync(join(f.run, "tree"))).toBe(false);
  expect(existsSync(join(f.run, "review.md"))).toBe(true);
});

// case: PRV-022
test("a GitHub failure while publishing leaves the pull-request job completed with its result and publication failed", async () => {
  const findings = [finding(1), finding(2)];
  const f = await reviewing("pull_request", validReview(findings));
  const { gh, calls } = recordingGitHub(new Set(["getPull"]));
  const logs = await finalize(f, gh);
  expect(calls).toContain("getPull");
  expect(f.queue.get(f.job.id), logs.join("\n")).toMatchObject({ state: "completed", publication_state: "failed" });
  expect(f.queue.resultFor(f.job.id)?.review.findings).toEqual(findings);
});

// case: PRV-023
test("a pre-PR job completes without any GitHub pull-request lookup or comment", async () => {
  const f = await reviewing("pre_pr", validReview([finding(1)]));
  const { gh, calls } = recordingGitHub();
  const logs = await finalize(f, gh);
  expect(f.queue.get(f.job.id), logs.join("\n")).toMatchObject({ state: "completed", publication_state: "none" });
  expect(calls).toEqual([]);
});

// An incremental review leaves out findings already posted on the PR. The findings it still publishes keep the
// IDs of their positions in the stored review, and the run directory keeps the complete review.
test("publication after dedupe keeps original finding IDs and leaves review.json complete", async () => {
  const findings = [finding(1), { ...finding(20), title: "Session token is written to the request log" }, finding(2), finding(25)];
  const f = await reviewing("pull_request", validReview(findings), "c".repeat(40));
  let payload: { body: string; comments: { body: string }[] } | null = null;
  const handlers: Record<string, (...a: unknown[]) => unknown> = {
    getPull: () => ({ repo, number: 7, head_sha: HEAD, base_sha: BASE, base_ref: "main", title: "T", draft: false, state: "open" }),
    // Our earlier inline comment on line 20 matches finding 2 (F002).
    botLogin: () => "acme-reviewer[bot]",
    listPullReviewComments: () => [{ user: "acme-reviewer[bot]", path: "app.ts", line: 20, start_line: null, body: "🐞 Correctness | 🟠 PRIORITY-2\n\n**Session token is written to the request log**" }],
    listPullReviews: () => [],
    createPullReview: (_r: unknown, _p: unknown, input: unknown) => {
      payload = input as typeof payload;
      throw new Error("stop after capturing the review payload");
    },
  };
  const gh = new Proxy({}, {
    get: (_t, prop) => typeof prop === "string" && prop in handlers ? async (...a: unknown[]) => handlers[prop]!(...a) : undefined,
  }) as GitHubClient;
  const logs = await finalize(f, gh);
  expect(f.queue.get(f.job.id), logs.join("\n")).toMatchObject({ state: "completed", publication_state: "failed" });
  const sent = payload as { body: string; comments: { body: string }[] } | null;
  expect(sent, logs.join("\n")).not.toBeNull();
  expect(sent!.comments.map(c => c.body.split("\n").at(-1)!.split(" ")[0])).toEqual(["`F001`", "`F003`"]);
  expect(sent!.body).toContain("| F004 |");
  expect(sent!.body).toContain("F004 [P2] app.ts:25 (outside diff)");
  expect(sent!.body).toContain("1 of 4 findings were already posted on this PR and are left out here; their IDs are skipped.");
  expect(sent!.body).not.toContain("F002");
  const onDisk = JSON.parse(await readFile(join(f.run, "review.json"), "utf8")) as Review;
  expect(onDisk.findings).toEqual(findings);
  expect(await readFile(join(f.run, "review.md"), "utf8")).toContain("| F002 |");
  expect(f.queue.resultFor(f.job.id)?.review.findings).toEqual(findings);
});

function stored(job: Job, title: string): StoredResult {
  const review: Review = {
    schema_version: 1, job_id: job.id, head_sha: job.head_sha, walkthrough: [`Walkthrough for ${title}.`],
    lanes: [{ id: "core", status: "completed", raw_findings: 1 }], findings: [finding(1)], dropped: [],
  };
  return { schema_version: 1, review, summary_markdown: `## ${title}\n`, completed_at: "2026-10-23T12:00:00.000Z" };
}

function finish(q: QueueStore, job: Job, title: string): StoredResult {
  q.transition(job.id, "preparing");
  q.transition(job.id, "reviewing");
  const value = stored(job, title);
  q.complete(job.id, value);
  return value;
}

function evidence(q: QueueStore, id: string) {
  return {
    job: q.get(id),
    result: q.resultFor(id),
    posted: q.postedForJob(id),
    findings: q.db.query("SELECT fingerprint, posted, inline FROM findings WHERE job_id = ? ORDER BY fingerprint").all(id),
  };
}

// case: CRP-001
// case: CRP-002
// case: CRP-003
test("startup recovery fails interrupted publication, preserves mixed non-pending work, and is safe to repeat", async () => {
  const dir = await mkdtemp(join(tmpdir(), "worker-pub-recover-"));
  roots.push(dir);
  const q = new QueueStore(":memory:", 4);
  const sha = (n: number) => n.toString(16).padStart(40, "a");

  const interrupted = q.enqueue({ repo, pr: 11, head_sha: sha(1), base_ref: "main", title: "Interrupted publication" }).job;
  const interruptedResult = finish(q, interrupted, "Interrupted publication");
  q.insertFinding({ job_id: interrupted.id, fingerprint: "fp-int", lane_ids: ["core"], model: null, survived_verification: true, priority: "P2", posted: false, inline: true });
  q.recordPosted({ job_id: interrupted.id, review_id: 9001, commit_sha: interrupted.head_sha, inline_comment_ids: [11], extra_comment_ids: [12], completion_comment_id: 13 });
  q.setPublication(interrupted.id, "pending");

  const posted = q.enqueue({ repo, pr: 12, head_sha: sha(2), base_ref: "main", title: "Already posted review" }).job;
  finish(q, posted, "Already posted review");
  q.recordPosted({ job_id: posted.id, review_id: 12, commit_sha: posted.head_sha, inline_comment_ids: [21], extra_comment_ids: [], completion_comment_id: 22 });
  q.setPublication(posted.id, "posted");

  const alreadyFailed = q.enqueue({ repo, pr: 13, head_sha: sha(3), base_ref: "main", title: "Already failed publication" }).job;
  finish(q, alreadyFailed, "Already failed publication");
  q.insertFinding({ job_id: alreadyFailed.id, fingerprint: "fp-fail", lane_ids: ["core"], model: null, survived_verification: true, priority: "P2", posted: false, inline: false });
  q.setPublication(alreadyFailed.id, "failed");

  const stale = q.enqueue({ repo, pr: 14, head_sha: sha(4), base_ref: "main", title: "Stale publication" }).job;
  finish(q, stale, "Stale publication");
  q.setPublication(stale.id, "stale");

  const pre = q.enqueuePrePr({ repo, head_sha: sha(5), base_sha: sha(6), base_ref: "main", title: "Never expected to publish" }, 5);
  if ("busy" in pre) throw new Error("unexpected busy");
  const never = pre.job;
  finish(q, never, "Never expected to publish");

  const queued = q.enqueue({ repo, pr: 16, head_sha: sha(7), base_ref: "main", title: "Still queued" }).job;

  const before = {
    interrupted: evidence(q, interrupted.id),
    posted: evidence(q, posted.id),
    alreadyFailed: evidence(q, alreadyFailed.id),
    stale: evidence(q, stale.id),
    never: evidence(q, never.id),
    queued: q.get(queued.id),
    ids: q.listJobs({ repositories: [repo], limit: 50 }).map(j => j.id).sort(),
  };

  const { gh, calls } = recordingGitHub();
  const logs: string[] = [];
  const worker = new Worker({ cfg: cfg(dir), repos: new Map(), queue: q, gh, log: m => logs.push(m) });
  worker.recover(new AbortController().signal);
  await worker.drain();

  expect(calls, logs.join("\n")).toEqual([]);
  expect(worker.inflight).toBe(0);
  expect(q.listByState("queued").map(j => j.id)).toEqual([queued.id]);
  expect(q.listJobs({ repositories: [repo], limit: 50 }).map(j => j.id).sort()).toEqual(before.ids);

  expect(q.get(interrupted.id)).toMatchObject({
    id: interrupted.id, state: "completed", publication_state: "failed",
    created_at: before.interrupted.job?.created_at, updated_at: before.interrupted.job?.updated_at,
  });
  expect(q.resultFor(interrupted.id)).toEqual(interruptedResult);
  expect(evidence(q, interrupted.id)).toEqual({
    ...before.interrupted,
    job: { ...before.interrupted.job!, publication_state: "failed" },
  });

  expect(evidence(q, posted.id)).toEqual(before.posted);
  expect(evidence(q, alreadyFailed.id)).toEqual(before.alreadyFailed);
  expect(evidence(q, stale.id)).toEqual(before.stale);
  expect(evidence(q, never.id)).toEqual(before.never);
  expect(q.get(queued.id)).toEqual(before.queued);

  const dash = Object.fromEntries((await dashboardJobs(q, dir, [repo])).map(j => [j.id, j]));
  expect(dash[interrupted.id]).toMatchObject({ id: interrupted.id, state: "completed", publication: "failed", has_result: true });
  expect(dash[posted.id]).toMatchObject({ id: posted.id, state: "completed", publication: "posted", has_result: true });
  expect(dash[alreadyFailed.id]).toMatchObject({ id: alreadyFailed.id, state: "completed", publication: "failed", has_result: true });
  expect(dash[stale.id]).toMatchObject({ id: stale.id, state: "completed", publication: "stale", has_result: true });
  expect(dash[never.id]).toMatchObject({ id: never.id, state: "completed", publication: "none", has_result: true });
  expect(dash[queued.id]).toMatchObject({ id: queued.id, state: "queued", publication: "none", has_result: false });

  const afterFirst = {
    interrupted: evidence(q, interrupted.id),
    posted: evidence(q, posted.id),
    alreadyFailed: evidence(q, alreadyFailed.id),
    stale: evidence(q, stale.id),
    never: evidence(q, never.id),
    queued: q.get(queued.id),
    ids: q.listJobs({ repositories: [repo], limit: 50 }).map(j => j.id).sort(),
  };
  worker.recover(new AbortController().signal);
  await worker.drain();
  expect(calls).toEqual([]);
  expect(evidence(q, interrupted.id)).toEqual(afterFirst.interrupted);
  expect(evidence(q, posted.id)).toEqual(afterFirst.posted);
  expect(evidence(q, alreadyFailed.id)).toEqual(afterFirst.alreadyFailed);
  expect(evidence(q, stale.id)).toEqual(afterFirst.stale);
  expect(evidence(q, never.id)).toEqual(afterFirst.never);
  expect(q.get(queued.id)).toEqual(afterFirst.queued);
  expect(q.listJobs({ repositories: [repo], limit: 50 }).map(j => j.id).sort()).toEqual(afterFirst.ids);
  const dashAgain = Object.fromEntries((await dashboardJobs(q, dir, [repo])).map(j => [j.id, j]));
  expect(dashAgain[interrupted.id]).toMatchObject({ id: interrupted.id, state: "completed", publication: "failed", has_result: true });
});
