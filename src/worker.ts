import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { GitHubClient } from "./github/client.ts";
import { mirrorDir, runDir as runDirOf, sessionDir } from "./lib/config.ts";
import type { GlobalConfig, Job, Manifest, PipelineKind, PullRequestInfo, RepoConfig, Review } from "./lib/types.ts";
import { collectSessionUsage, ingestSessionUsage } from "./metrics/usage.ts";
import { collectRunCost } from "./metrics/run-cost.ts";
import { fingerprint } from "./post/fingerprint.ts";
import { type LaneMetrics, planPublication, type PostPlan, renderShadow } from "./post/render.ts";
import { dropPostedDuplicates } from "./post/dedupe.ts";
import { enqueueForPostHead, incrementalReviewLabel, postHeadAction, type PostHeadAction } from "./post/freshness.ts";
import { postLive, type LiveGitHub, type PostedIds } from "./post/live.ts";
import { setFluxStatus, setReviewStatus } from "./post/status.ts";
import { validateRun } from "./post/validate.ts";
import { appendEstimateToAck, applyPartialBanner, formatEstimateLine, type FinderEstimate } from "./finders/estimate.ts";
import { DEFAULT_COST_CEILING_USD, DEFAULT_PREPARE_TIMEOUT_MIN } from "./finders/types.ts";
import { runV2Pipeline } from "./pipeline/index.ts";
import { PrepareFailure, prepareJob, type PreparedJob } from "./prepare/index.ts";
import { cleanupJobScratch, waitScratchGate } from "./janitor/index.ts";
import { addDetachedWorktree, removeDetachedWorktree } from "./prepare/mirror.ts";
import type { QueueStore } from "./queue/store.ts";
import { countReviewedCommits } from "./triage/reviewed-commits.ts";

export type WorkerDeps = {
  cfg: GlobalConfig;
  repos: Map<string, RepoConfig>;
  queue: QueueStore;
  gh: GitHubClient;
  log: (msg: string) => void;
};

/** ReviewBot always runs the v2 in-process cascade; no external terminal coordinator. */
export function usesCoordinatorTerminal(_pipeline?: PipelineKind): boolean {
  return false;
}

/** Keep the base checkout alive only while the v2 pipeline consumes it. */
export async function withBaseWorktree<T>(
  gitDir: string,
  runDir: string,
  baseSha: string,
  log: (msg: string) => void,
  run: (baseDir: string | undefined) => Promise<T>,
  worktrees = { add: addDetachedWorktree, remove: removeDetachedWorktree },
): Promise<T> {
  const path = join(runDir, `base-${randomUUID()}`);
  let baseDir: string | undefined;
  try {
    try {
      await worktrees.add(gitDir, path, baseSha);
      baseDir = path;
    } catch (error) {
      log(`base worktree unavailable: ${(error as Error).message}`);
    }
    return await run(baseDir);
  } finally {
    await worktrees.remove(gitDir, path).catch(error => log(`base worktree teardown: ${(error as Error).message}`));
  }
}

/**
 * Publication of an already-completed pull-request review. Never changes the job state or its stored result:
 * success marks publication `posted` (or `stale` when the PR head has since moved), failure marks it `failed`.
 */
export async function finishReviewPost(opts: {
  mode: "shadow" | "live";
  job: Job;
  review: Review;
  plan: PostPlan;
  queue: QueueStore;
  gh: LiveGitHub;
  action: PostHeadAction;
  /** The PR as it is now: follow-ups pin its head and base. */
  live: Pick<PullRequestInfo, "head_sha" | "base_sha">;
  autoReview: boolean;
  runDir: string;
  log: (msg: string) => void;
}): Promise<boolean> {
  const { mode, job, review, plan, queue, gh, action, live, autoReview, runDir, log } = opts;
  if (job.kind !== "pull_request" || job.pr === null) throw new Error(`${job.id}: only pull-request jobs publish`);
  let posted: PostedIds | null = null;
  if (mode === "live") {
    queue.setPublication(job.id, "pending");
    try {
      posted = await postLive(gh, job.repo, job.pr, plan);
    } catch (e) {
      queue.setPublication(job.id, "failed");
      log(`${job.id}: publication failed: ${(e as Error).message}`);
      return false;
    }
    queue.recordPosted({
      job_id: job.id,
      review_id: posted.review_id,
      commit_sha: posted.commit_sha,
      inline_comment_ids: posted.inline_comment_ids,
      extra_comment_ids: posted.extra_comment_ids,
      completion_comment_id: posted.completion_comment_id,
    });
    queue.setPublication(job.id, action === "post" ? "posted" : "stale");
  }
  const summaryOnly = new Set(plan.summaryOnly.map(f => fingerprint(f.file, f.line, f.title)));
  for (const f of review.findings) {
    const fp = fingerprint(f.file, f.line, f.title);
    queue.insertFinding({
      job_id: job.id,
      fingerprint: fp,
      lane_ids: f.lanes,
      model: null,
      survived_verification: f.verifier !== "refuted",
      priority: f.priority,
      posted: posted !== null,
      inline: !summaryOnly.has(fp),
    });
  }
  queue.setLastReviewed(job.repo, job.pr, job.head_sha);
  // Without automatic review, a moved head never enqueues another paid review; a mention or submission must ask.
  const follow = autoReview && action === "post_and_enqueue"
    ? enqueueForPostHead(queue.enqueue.bind(queue), job, live, action)
    : null;
  const what = posted ? `posted review ${posted.review_id} (complete: ${posted.completion_comment_id})` : `rendered ${join(runDir, "review.md")}`;
  log(follow ? `${job.id}: ${what}; head moved, enqueued ${follow.job.id}` : `${job.id}: ${what}`);
  return true;
}

/**
 * Drives jobs from the queue: prepare -> coordinator terminal -> validate -> render (shadow) or post (live).
 * Holds no GitHub token beyond the prepare fetch and never passes one to the coordinator process.
 */
export class Worker {
  readonly #d: WorkerDeps;
  readonly #inflight = new Map<string, Promise<void>>();

  constructor(deps: WorkerDeps) {
    this.#d = deps;
  }

  get inflight(): number {
    return this.#inflight.size;
  }

  inflightJobIds(): string[] {
    return [...this.#inflight.keys()];
  }

  /** Startup recovery: jobs cut off mid-prepare fail; jobs mid-review are watched again for the rest of their window; interrupted pending publication is failed without retry. */
  recover(signal: AbortSignal): void {
    const { queue, log } = this.#d;
    const n = queue.failPendingPublications();
    if (n) log(`publication failed (interrupted): ${n}`);
    for (const job of queue.listByState("preparing")) {
      // A v2 pipeline runs while the job is `preparing`; its partial spend is recorded before the job fails.
      this.#track(job.id, (async () => {
        await this.#recordRunUsage(job).catch(e => log(`${job.id}: usage: ${(e as Error).message}`));
        queue.transition(job.id, "failed", "interrupted");
        await cleanupJobScratch(this.#d.cfg, this.#d.queue.get(job.id) ?? job, this.#d.queue).catch(() => {});
        log(`${job.id}: failed (interrupted during prepare)`);
      })());
    }
    for (const job of queue.listByState("reviewing")) {
      const elapsed = Date.now() - Date.parse(job.updated_at);
      log(`${job.id}: re-attaching to review in progress`);
      this.#track(job.id, this.#review(job, Math.max(0, this.#timeoutMs() - elapsed), signal));
    }
  }

  /** Claims and starts as many queued jobs as concurrency allows. Returns the number started. */
  dispatch(signal: AbortSignal): number {
    const { cfg, queue, log } = this.#d;
    let started = 0;
    while (!signal.aborted) {
      const job = queue.claimNext();
      if (!job) return started;
      void setFluxStatus(this.#d.gh, this.#d.repos.get(job.repo), job.repo, job.base_ref, job.head_sha, "pending", "Review in progress", log, cfg.mode === "live" && job.kind === "pull_request");
      started++;
      this.#track(job.id, this.#run(job, signal));
    }
    return started;
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.#inflight.values()]);
  }

  #track(id: string, p: Promise<void>): void {
    const done = p.finally(() => this.#inflight.delete(id));
    this.#inflight.set(id, done);
  }

  #timeoutMs(): number {
    return this.#d.cfg.coordinator_timeout_min * 60_000;
  }

  async #run(job: Job, signal: AbortSignal): Promise<void> {
    const { cfg, repos, queue, gh, log } = this.#d;
    const repo = repos.get(job.repo);
    try {
      if (!repo) throw new JobError("repo_not_configured", `${job.repo} is not in repos.yml`);
      let pr: PullRequestInfo | null = null;
      let prepared: PreparedJob;
      if (job.kind === "pull_request" && job.pr !== null) {
        pr = await gh.getPull(job.repo, job.pr);
        if (pr.closed) throw new JobSkip("closed");
        if (pr.draft) throw new JobSkip("draft");
        if (pr.head_sha !== job.head_sha) throw new JobSkip("superseded");
        const checks = await gh.listCheckRunsForRef(job.repo, job.head_sha);
        const token = await gh.auth.installationToken(job.repo);
        await waitScratchGate(job.id);
        prepared = await prepareJob({ cfg, repo, pr, job_id: job.id, base_sha: job.base_sha, checks, auth: { token }, since_sha: job.since_sha });
      } else if (job.kind === "pre_pr" && job.base_sha !== null) {
        // Pre-PR: repository fetch only. No pull-request lookup, checks, or publication.
        const token = await gh.auth.installationToken(job.repo);
        await waitScratchGate(job.id);
        prepared = await prepareJob({
          cfg, repo, checks: [], auth: { token },
          prePr: { id: job.id, repo: job.repo, head_sha: job.head_sha, base_sha: job.base_sha, base_ref: job.base_ref, title: job.title },
        });
      } else {
        throw new JobError("invalid_job", `${job.id}: inconsistent kind ${job.kind}`);
      }
      const { runDir, manifest } = prepared;
      queue.setMergeBase(job.id, manifest.base_sha);

      {
        let alreadyReviewedCommits: string | undefined;
        if (pr && repo.release_base && job.base_ref === repo.release_base) {
          try {
            const token = await gh.auth.installationToken(job.repo);
            const heads = (queue.db.query("SELECT DISTINCT head_sha FROM jobs WHERE repo = ? AND state = 'completed' AND kind = 'pull_request'").all(job.repo) as { head_sha: string }[]).map(row => row.head_sha);
            if (heads.length > 0) {
              const commits: string[] = [];
              for (let page = 1; ; page++) {
                const response = await fetch(`${gh.auth.apiBase}/repos/${job.repo}/pulls/${job.pr}/commits?per_page=100&page=${page}`, {
                  headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
                });
                if (!response.ok) throw new Error("PR commits unavailable");
                const rows = await response.json() as { sha: string }[];
                commits.push(...rows.map(row => row.sha));
                if (rows.length < 100) break;
              }
              alreadyReviewedCommits = await countReviewedCommits(commits, heads, mirrorDir(cfg, repo.name));
            }
          } catch { /* Informational history must not block a review. */ }
        }
        await withBaseWorktree(mirrorDir(cfg, repo.name), runDir, manifest.base_sha, log, async baseDir => {
          signal.throwIfAborted();
          const prepareMin = cfg.stages?.finders.prepare_timeout_min ?? DEFAULT_PREPARE_TIMEOUT_MIN;
          const costCeiling = cfg.stages?.finders.cost_ceiling_usd ?? DEFAULT_COST_CEILING_USD;
          await runV2Pipeline({
            cfg,
            repo,
            runDir,
            headDir: join(runDir, "tree"),
            baseDir,
            baseBranch: job.base_ref,
            headBranch: job.head_ref ?? pr?.head_ref,
            gitDir: mirrorDir(cfg, repo.name),
            title: pr?.title ?? job.title ?? "",
            alreadyReviewedCommits,
            forceFull: job.force_full,
            diffPath: join(runDir, "diff.patch"),
            signal,
            attempt: job.attempt,
            log,
            onStage: (stage, detail) => queue.setStage(job.id, stage, detail),
            finderBudget: {
              deadlineMs: Date.now() + prepareMin * 60_000,
              costCeilingUsd: costCeiling,
            },
          });
          await patchAckWithEstimate({ gh, job, runDir, log });
          await applyPartialBanner(runDir);
        });
        queue.transition(job.id, "reviewing");
        log(`${job.id}: v2 pipeline wrote review.json`);
      }
    } catch (e) {
      await this.#finishFailed(job, e);
      return;
    }
    await this.#review(queue.get(job.id)!, this.#timeoutMs(), signal);
  }

  async #review(job: Job, timeoutMs: number, signal: AbortSignal): Promise<void> {
    const { cfg, queue, log } = this.#d;
    const runDir = runDirOf(cfg, job.id);
    let plan: PostPlan | undefined;
    let completed: { review: Review; metrics: LaneMetrics } | undefined;
    try {
      const result = await validateRun(runDir);
      if (!result.ok || !result.review || !result.manifest) {
        throw new JobError("invalid_review", result.errors.join("; "));
      }
      const { review, manifest } = result;
      await this.#recordRunUsage(job).catch(e => log(`${job.id}: usage: ${(e as Error).message}`));
      const metrics = await this.#ingestMetrics(job.id, manifest);
      for (const lane of review.lanes) {
        const m = manifest.lanes.find(l => l.id === lane.id)!;
        queue.upsertLaneRun({
          job_id: job.id,
          lane_id: lane.id,
          lane: m.lane,
          model: m.model ?? null,
          status: lane.reason ? `${lane.status}:${lane.reason}` : lane.status,
          latency_ms: null,
          input_tokens: null,
          output_tokens: null,
          cache_tokens: null,
          cost_usd: null,
          raw_findings: String(lane.raw_findings),
        });
      }
      // A review in which no lane produced output is an infrastructure failure, not a clean review.
      const ran = review.lanes.filter(l => l.status !== "skipped");
      if (ran.length > 0 && ran.every(l => l.status === "failed")) {
        throw new JobError("all_lanes_failed", ran.map(l => `${l.id}: ${l.reason ?? "failed"}`).join("; "));
      }
      // The durable result must describe exactly this job's pinned head.
      if (review.job_id !== job.id || review.head_sha !== job.head_sha || manifest.head_sha !== job.head_sha) {
        throw new JobError("invalid_review", "review does not match the job's head");
      }
      queue.setStage(job.id, "result");
      plan = await renderShadow(runDir, metrics);
      if (job.since_sha) {
        const label = incrementalReviewLabel(job.since_sha, job.head_sha);
        const md = await Bun.file(join(runDir, "review.md")).text();
        if (!md.includes(label)) await Bun.write(join(runDir, "review.md"), `${label}\n\n${md}`);
      }
      const summary = await Bun.file(join(runDir, "review.md")).text();
      // Every finding, including summary-only ones, and the full rendering; stored with `completed` in one transaction.
      queue.complete(job.id, { schema_version: 1, review: structuredClone(review), summary_markdown: summary, completed_at: new Date().toISOString() });
      log(`${job.id}: completed; result stored`);
      completed = { review, metrics };
    } catch (e) {
      await this.#finishFailed(job, e);
      return;
    }
    if (job.kind === "pull_request" && plan && completed) {
      try {
        await this.#publish(job, completed.review, plan, completed.metrics, runDir);
      } catch (e) {
        // Publication is optional evidence; its failure never touches the completed result.
        queue.setPublication(job.id, "failed");
        log(`${job.id}: publication failed: ${(e as Error).message}`);
      }
    }
    // After the terminal transition: cleanup failures are logged, never turned into a second state change.
    await cleanupJobScratch(cfg, queue.get(job.id) ?? job, queue).catch(e => log(`${job.id}: teardown: ${(e as Error).message}`));
  }

  /** Pull-request publication of a completed review against the PR's current head. */
  async #publish(job: Job, review: Review, plan: PostPlan, metrics: LaneMetrics, runDir: string): Promise<void> {
    const { cfg, queue, gh, log } = this.#d;
    if (job.pr === null) return;
    const live = await gh.getPull(job.repo, job.pr);
    const ancestor = live.head_sha === job.head_sha || (await gh.isAncestor(job.repo, job.head_sha, live.head_sha));
    const action = postHeadAction(job.head_sha, live.head_sha, ancestor);
    if (action === "skip_and_full") {
      queue.setPublication(job.id, "stale");
      const follow = cfg.auto_review === true ? enqueueForPostHead(queue.enqueue.bind(queue), job, live, action) : null;
      log(`${job.id}: head rewritten; publication stale${follow ? `, enqueued ${follow.job.id}` : ""}`);
      return;
    }
    let postPlan = plan;
    let posting = review;
    if (job.since_sha) {
      try {
        const prior = [...(await gh.listPullReviewComments(job.repo, job.pr)), ...(await gh.listPullReviews(job.repo, job.pr))];
        let botLogin: string | undefined;
        try { botLogin = await gh.botLogin(); } catch { /* Fall back to marker matching. */ }
        const kept = new Set(dropPostedDuplicates(review.findings, prior, botLogin));
        if (kept.size !== review.findings.length) {
          // Leave review.json and review.md untouched: they are the complete result. Retained findings keep the
          // IDs of their positions in that result.
          const omit = new Set(review.findings.flatMap((f, i) => kept.has(f) ? [] : [i]));
          posting = { ...review, findings: review.findings.filter(f => kept.has(f)) };
          postPlan = await planPublication(runDir, omit);
        }
      } catch (e) {
        log(`${job.id}: dedupe skipped: ${(e as Error).message}`);
      }
    }
    queue.setStage(job.id, "post");
    const published = await finishReviewPost({
      mode: cfg.mode,
      job,
      review: posting,
      plan: postPlan,
      queue,
      gh,
      action,
      live,
      autoReview: cfg.auto_review === true,
      runDir,
      log,
    });
    if (published) await setReviewStatus(gh, this.#d.repos.get(job.repo), job.repo, job.base_ref, job.head_sha, review, log, cfg.mode === "live");
  }

  /** Reads OMP session usage into state.db and returns per-lane figures for the summary table. */
  async #ingestMetrics(jobId: string, manifest: Manifest): Promise<LaneMetrics> {
    const usage = await collectSessionUsage(sessionDir(this.#d.cfg, jobId), manifest.lanes);
    ingestSessionUsage(this.#d.queue, jobId, usage);
    const out: LaneMetrics = {};
    for (const lane of usage.lanes) {
      if (!lane.lane_id) continue;
      out[lane.lane_id] = {
        duration: lane.latency_ms == null ? undefined : `${Math.round(lane.latency_ms / 1000)} s`,
        cost: lane.usage.cost_usd == null ? undefined : `$${lane.usage.cost_usd.toFixed(3)}`,
      };
    }
    return out;
  }

  /**
   * A failed or timed-out coordinator still spent credits. Records whatever the session dir holds so the monthly
   * budget guard counts it. No session dir (failed before launch) records nothing.
   */
  async #ingestFailedUsage(job: Job): Promise<void> {
    const { cfg, queue } = this.#d;
    if (!usesCoordinatorTerminal(cfg.pipeline)) {
      await this.#recordRunUsage(job);
      return;
    }
    const manifest = Bun.file(join(runDirOf(cfg, job.id), "manifest.json"));
    const lanes = (await manifest.exists()) ? ((await manifest.json()) as Manifest).lanes : [];
    const usage = await collectSessionUsage(sessionDir(cfg, job.id), lanes);
    if (usage.lanes.length === 0 && usage.unmapped.length === 0 && usage.coordinator.input_tokens === 0) return;
    ingestSessionUsage(queue, job.id, usage);
  }

  /**
   * v2 spend of the job's current attempt, read from its run directory into the monthly budget totals. Recording is
   * idempotent, so success, failure and recovery paths may all record without double counting. Readable spend is
   * always recorded; a complete collection (even with no sources) also marks the attempt fully recorded, so the
   * dashboard stops rescanning the run directory.
   */
  async #recordRunUsage(job: Job): Promise<void> {
    const { cfg, queue } = this.#d;
    if (usesCoordinatorTerminal(cfg.pipeline)) return;
    const attempt = queue.get(job.id)?.attempt ?? job.attempt;
    if (attempt < 1) return;
    queue.recordRunUsage(job.id, attempt, await collectRunCost(runDirOf(cfg, job.id)));
  }

  /** Marks the job failed or skipped. Scratch goes after usage is recorded; the terminal stays open for inspection on failure. */
  async #finishFailed(job: Job, e: unknown): Promise<void> {
    const { cfg, queue, log } = this.#d;
    const skip = e instanceof JobSkip;
    const reason = e instanceof JobSkip || e instanceof JobError || e instanceof PrepareFailure ? e.reason : "error";
    queue.transition(job.id, skip ? "skipped" : "failed", reason);
    if (!skip) await setFluxStatus(this.#d.gh, this.#d.repos.get(job.repo), job.repo, job.base_ref, job.head_sha, "error", `Review failed: ${reason}`, log, cfg.mode === "live" && job.kind === "pull_request");
    log(`${job.id}: ${skip ? "skipped" : "failed"} (${reason})${skip ? "" : `: ${(e as Error).message}`}`);
    await this.#ingestFailedUsage(job).catch(err => log(`${job.id}: usage: ${(err as Error).message}`));
    await cleanupJobScratch(cfg, queue.get(job.id) ?? job, queue).catch(err => log(`${job.id}: teardown: ${(err as Error).message}`));
  }
}

async function patchAckWithEstimate(opts: {
  gh: GitHubClient;
  job: Job;
  runDir: string;
  log: (msg: string) => void;
}): Promise<void> {
  const id = opts.job.ack_comment_id;
  const kind = opts.job.ack_comment_kind;
  const prior = opts.job.ack_body;
  if (id == null || !kind || prior == null) return;
  const estimatePath = join(opts.runDir, "estimate.json");
  if (!existsSync(estimatePath)) return;
  try {
    const estimate = JSON.parse(await Bun.file(estimatePath).text()) as FinderEstimate;
    const body = appendEstimateToAck(prior, formatEstimateLine(estimate));
    if (body === prior) return;
    if (kind === "review") await opts.gh.updatePullReviewComment(opts.job.repo, id, body);
    else await opts.gh.updateIssueComment(opts.job.repo, id, body);
  } catch (e) {
    opts.log(`${opts.job.id}: ack estimate patch failed: ${(e as Error).message}`);
  }
}


class JobError extends Error {
  constructor(readonly reason: string, message: string) {
    super(message);
  }
}

class JobSkip extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
