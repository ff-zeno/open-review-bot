import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import { jobId, prePrJobId } from "../lib/config.ts";
import type { Job, JobKind, JobState, Priority, PublicationState, Review } from "../lib/types.ts";
import { sumSpend, type RunCostCollection, type RunCostSource } from "../metrics/run-cost.ts";
import { summarizeProviderCosts, type ProviderCostSummary, type ProviderUsageDetail } from "../metrics/provider-costs.ts";

const SCHEMA_VERSION = 16;

// `completed` is reachable only through `complete`, which commits the validated result in the same transaction.
// `unavailable` is reachable only by migration (legacy successful jobs without a stored result).
const ALLOWED: Record<JobState, Record<string, true>> = {
  queued: { preparing: true, skipped: true, failed: true },
  preparing: { reviewing: true, failed: true, skipped: true },
  reviewing: { failed: true, skipped: true },
  completed: {},
  failed: {},
  skipped: {},
  unavailable: {},
};

const STATES: Record<JobState, true> = {
  queued: true,
  preparing: true,
  reviewing: true,
  completed: true,
  failed: true,
  skipped: true,
  unavailable: true,
};

const PUBLICATION: Record<PublicationState, true> = { none: true, pending: true, posted: true, failed: true, stale: true };

/** `base_sha` pins the comparison base at admission; intake always sets it. Absent only on legacy-shaped callers. */
export type EnqueueInput = { repo: string; pr: number; head_sha: string; base_sha?: string | null; base_ref: string; head_ref?: string | null; since_sha?: string | null; force_full?: boolean; title?: string; requested_by?: string | null; force?: boolean };
export type EnqueueResult = { job: Job; inserted: boolean; superseded: number };
export type PrePrEnqueueInput = { repo: string; head_sha: string; base_sha: string; base_ref: string; title: string | null; requested_by?: string | null; force?: boolean };
/** `busy`: a new attempt would exceed the active pre-PR limit. Reusable reviews bypass that limit. */
export type PrePrEnqueueResult = { job: Job; inserted: boolean } | { busy: true };
export type StoredResult = { schema_version: 1; review: Review; summary_markdown: string; completed_at: string };
export type JobListFilter = { repositories: readonly string[]; states?: readonly JobState[]; limit: number };
export type RunUsageRow = Omit<RunCostSource, "attempt" | "provider_usage"> & { job_id: string; attempt: number; recorded_at: string; provider_usage?: ProviderUsageDetail[] | null };

export type LaneRunRow = {
  job_id: string;
  lane_id: string;
  lane: string;
  model: string | null;
  status: string | null;
  latency_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_tokens: number | null;
  cost_usd: number | null;
  raw_findings: string | null;
};

export type CoordinatorUsageRow = {
  job_id: string;
  input_tokens: number;
  output_tokens: number;
  cache_tokens: number;
  cost_usd: number | null;
};

export type FindingRow = {
  job_id: string;
  fingerprint: string;
  lane_ids: string[];
  model: string | null;
  survived_verification: boolean | null;
  priority: Priority | null;
  posted: boolean;
  inline: boolean;
};

export type FeedbackRow = {
  fingerprint: string;
  kind: string;
  value: string | null;
  at: string;
};

export type PostedReviewRow = {
  job_id: string;
  review_id: number;
  commit_sha: string;
  inline_comment_ids: number[];
  extra_comment_ids: number[];
  /** Null only for reviews posted before completion comments existed. */
  completion_comment_id: number | null;
  posted_at: string;
};

type PostedRawRow = {
  job_id: string;
  review_id: number;
  commit_sha: string;
  inline_comment_ids: string;
  extra_comment_ids: string;
  completion_comment_id: number | null;
  posted_at: string;
};

const POSTED_COLUMNS = "job_id, review_id, commit_sha, inline_comment_ids, extra_comment_ids, completion_comment_id, posted_at";

export class QueueError extends Error {
  override name = "QueueError";
}

export class QueueStore {
  readonly db: Database;
  readonly concurrency: number;
  private readonly now: () => Date;

  setStage(id: string, stage: string, detail?: string): void {
    const ts = this.now().toISOString();
    const result = this.db.run(
      `UPDATE jobs SET stage_started_at = CASE WHEN stage = ? THEN stage_started_at ELSE ? END, stage = ?, stage_detail = ? WHERE id = ?`,
      [stage, ts, stage, detail ?? null, id],
    );
    if (!result.changes) throw new QueueError(`job not found: ${id}`);
  }

  constructor(dbPath: string, concurrency: number, now: () => Date = () => new Date()) {
    if (!(concurrency >= 1)) throw new QueueError("concurrency must be >= 1");
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA busy_timeout = 5000");
    if (dbPath !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL");
    this.concurrency = concurrency;
    this.now = now;
    // The v8 jobs-table rebuild drops the parent table; foreign keys must be off while it runs.
    migrate(this.db);
    this.db.exec("PRAGMA foreign_keys = ON");
  }

  close(): void {
    this.db.close();
  }

  findReusableReview(repository: string, headSha: string): Job | undefined {
    const row = this.db.query(`SELECT j.* FROM jobs j WHERE j.repo = ? AND j.head_sha = ?
      AND (j.state IN ('queued', 'preparing', 'reviewing') OR
        (j.state = 'completed' AND EXISTS (SELECT 1 FROM review_results r WHERE r.job_id = j.id)))
      ORDER BY j.created_at DESC, j.run_number DESC, j.id DESC LIMIT 1`).get(repository, headSha) as JobRow | null;
    return row ? toJob(row) : undefined;
  }

  enqueue(input: EnqueueInput): EnqueueResult {
    return this.db.transaction(() => {
      const reusable = !input.force && this.findReusableReview(input.repo, input.head_sha);
      if (reusable) return { job: reusable, inserted: false, superseded: 0 };
      const existing = this.jobBySha(input.repo, input.pr, input.head_sha);
      const row = this.db.query(`SELECT MAX(run_number) AS n FROM jobs WHERE kind = 'pull_request' AND repo = ? AND pr = ? AND head_sha = ?`).get(input.repo, input.pr, input.head_sha) as { n: number | null };
      return this.insertPullRequest(input, existing ? (row.n ?? 0) + 1 : 1);
    })();
  }

  /**
   * An explicit full re-review of a head whose latest job completed. The completed job and its result stay as they
   * are; the new run gets its own identity (`jobId(..., run)`), record and run directory.
   */
  enqueueRerun(input: EnqueueInput): EnqueueResult {
    return this.db.transaction(() => {
      const latest = this.jobBySha(input.repo, input.pr, input.head_sha);
      if (!latest || latest.state !== "completed") {
        throw new QueueError(`rerun needs a completed job for ${input.repo}#${input.pr}@${input.head_sha}; latest is ${latest?.state ?? "absent"}`);
      }
      const row = this.db.query(
        `SELECT MAX(run_number) AS n FROM jobs WHERE kind = 'pull_request' AND repo = ? AND pr = ? AND head_sha = ?`,
      ).get(input.repo, input.pr, input.head_sha) as { n: number };
      return this.insertPullRequest({ ...input, since_sha: null, force_full: true }, row.n + 1);
    })();
  }

  /** Callers hold the transaction. A new pull-request job supersedes queued jobs for other heads of the same PR. */
  private insertPullRequest(input: EnqueueInput, runNumber: number): EnqueueResult {
    const ts = this.now().toISOString();
    const upd = this.db.run(
      `UPDATE jobs SET state = 'skipped', reason = 'superseded', updated_at = ?
       WHERE kind = 'pull_request' AND repo = ? AND pr = ? AND state = 'queued' AND head_sha != ?`,
      [ts, input.repo, input.pr, input.head_sha],
    );
    const id = jobId(input.repo, input.pr, input.head_sha, runNumber);
    this.insertJob({ id, kind: "pull_request", repo: input.repo, pr: input.pr, head_sha: input.head_sha, base_sha: input.base_sha ?? null, base_ref: input.base_ref, head_ref: input.head_ref ?? null, since_sha: input.since_sha ?? null, force_full: input.force_full === true, title: input.title ?? null, run_number: runNumber, requested_by: input.requested_by, ts });
    return { job: this.mustGet(id), inserted: true, superseded: upd.changes };
  }

  /** Reuse across review kinds; forced and unsuccessful attempts get a fresh immutable run. */
  enqueuePrePr(input: PrePrEnqueueInput, maxActive: number): PrePrEnqueueResult {
    return this.db.transaction(() => {
      const reusable = !input.force && this.findReusableReview(input.repo, input.head_sha);
      if (reusable) return { job: reusable, inserted: false };
      const previous = this.db.query(`SELECT MAX(run_number) AS n FROM jobs WHERE kind = 'pre_pr' AND repo = ? AND head_sha = ? AND base_sha = ?`).get(input.repo, input.head_sha, input.base_sha) as { n: number | null };
      const runNumber = (previous.n ?? 0) + 1;
      const active = this.db.query(
        `SELECT COUNT(*) AS n FROM jobs WHERE kind = 'pre_pr' AND state IN ('queued', 'preparing', 'reviewing')`,
      ).get() as { n: number };
      if (active.n >= maxActive) return { busy: true as const };
      const baseId = prePrJobId(input.repo, input.head_sha, input.base_sha);
      const id = runNumber === 1 ? baseId : `${baseId}-run-${runNumber}`;
      this.insertJob({ id, kind: "pre_pr", repo: input.repo, pr: null, head_sha: input.head_sha, base_sha: input.base_sha, base_ref: input.base_ref, since_sha: null, force_full: true, title: input.title, run_number: runNumber, ts: this.now().toISOString(), requested_by: input.requested_by ?? null });
      const job = this.mustGet(id);
      return { job, inserted: true };
    })();
  }

  prePrJob(repo: string, headSha: string, baseSha: string): Job | null {
    const row = this.db.query(`SELECT * FROM jobs WHERE kind = 'pre_pr' AND repo = ? AND head_sha = ? AND base_sha = ? ORDER BY run_number DESC LIMIT 1`).get(repo, headSha, baseSha) as JobRow | null;
    return row ? toJob(row) : null;
  }

  private insertJob(j: { id: string; kind: JobKind; repo: string; pr: number | null; head_sha: string; base_sha: string | null; base_ref: string; head_ref?: string | null; since_sha: string | null; force_full: boolean; title: string | null; run_number: number; ts: string; requested_by?: string | null }): void {
    this.db.run(
      `INSERT INTO jobs (id, kind, repo, pr, head_sha, base_sha, since_sha, force_full, base_ref, head_ref, title, run_number, requested_by, state, publication_state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'none', ?, ?)`,
      [j.id, j.kind, j.repo, j.pr, j.head_sha, j.base_sha, j.since_sha, j.force_full ? 1 : 0, j.base_ref, j.head_ref ?? null, j.title, j.run_number, j.requested_by ?? null, j.ts, j.ts],
    );
  }

  claimNext(): Job | null {
    return this.db.transaction(() => {
      const row = this.db.query(`SELECT COUNT(*) AS n FROM jobs WHERE state IN ('preparing', 'reviewing')`).get() as { n: number };
      if (row.n >= this.concurrency) return null;
      const next = this.db.query(`SELECT id FROM jobs WHERE state = 'queued' ORDER BY created_at ASC, id ASC LIMIT 1`).get() as { id: string } | null;
      if (!next) return null;
      return this.transitionUnlocked(next.id, "preparing");
    })();
  }

  /** `completed` is not a plain transition: use `complete`. */
  transition(id: string, to: JobState, reason?: string): Job {
    if (to === "completed" || to === "unavailable") throw new QueueError(`use complete() for ${to}`);
    return this.db.transaction(() => this.transitionUnlocked(id, to, reason))();
  }

  /** Commit the validated immutable result and the `completed` state together. The review must name this job and its pinned head. */
  complete(id: string, result: StoredResult): Job {
    return this.db.transaction(() => {
      const job = this.mustGet(id);
      if (job.state !== "reviewing") throw new QueueError(`illegal transition ${job.state} -> completed for ${id}`);
      if (result.review.job_id !== job.id || result.review.head_sha !== job.head_sha) {
        throw new QueueError(`result for ${result.review.job_id}@${result.review.head_sha} does not match job ${id}`);
      }
      this.db.run(
        `INSERT INTO review_results (job_id, schema_version, review_json, summary_markdown, completed_at) VALUES (?, ?, ?, ?, ?)`,
        [id, result.schema_version, JSON.stringify(result.review), result.summary_markdown, result.completed_at],
      );
      this.db.run(`UPDATE jobs SET state = 'completed', reason = NULL, updated_at = ? WHERE id = ?`, [result.completed_at, id]);
      return this.mustGet(id);
    })();
  }

  /** The stored result, only while the job is `completed`. */
  resultFor(id: string): StoredResult | null {
    const row = this.db.query(
      `SELECT r.schema_version, r.review_json, r.summary_markdown, r.completed_at FROM review_results r JOIN jobs j ON j.id = r.job_id
       WHERE r.job_id = ? AND j.state = 'completed'`,
    ).get(id) as { schema_version: number; review_json: string; summary_markdown: string; completed_at: string } | null;
    if (!row || row.schema_version !== 1) return null;
    return { schema_version: 1, review: JSON.parse(row.review_json) as Review, summary_markdown: row.summary_markdown, completed_at: row.completed_at };
  }

  setMergeBase(id: string, sha: string): void {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new QueueError(`merge-base must be a full SHA, got ${sha}`);
    const r = this.db.run(`UPDATE jobs SET merge_base_sha = ?, updated_at = ? WHERE id = ?`, [sha, this.now().toISOString(), id]);
    if (!r.changes) throw new QueueError(`job not found: ${id}`);
  }

  /** Publication is tracked apart from review completion; it never changes state or result. */
  setPublication(id: string, state: PublicationState): void {
    if (!PUBLICATION[state]) throw new QueueError(`invalid publication state ${state}`);
    const r = this.db.run(`UPDATE jobs SET publication_state = ? WHERE id = ?`, [state, id]);
    if (!r.changes) throw new QueueError(`job not found: ${id}`);
  }

  /** Record the mention acknowledgement so the estimate can edit that same comment. */
  setAckComment(id: string, ack: { id: number; kind: "issue" | "review"; body: string }): void {
    const r = this.db.run(
      `UPDATE jobs SET ack_comment_id = ?, ack_comment_kind = ?, ack_body = ? WHERE id = ?`,
      [ack.id, ack.kind, ack.body, id],
    );
    if (!r.changes) throw new QueueError(`job not found: ${id}`);
  }

  /**
   * Startup recovery: interrupted live publication is failed, never retried.
   * Changes only publication_state. Job state, result, timestamps, and posted evidence stay as stored.
   */
  failPendingPublications(): number {
    return this.db.run(`UPDATE jobs SET publication_state = 'failed' WHERE publication_state = 'pending'`).changes;
  }

  /** Newest first, restricted to the given repositories. */
  listJobs(filter: JobListFilter): Job[] {
    if (filter.repositories.length === 0) return [];
    for (const s of filter.states ?? []) if (!STATES[s]) throw new QueueError(`invalid state ${s}`);
    const repoMarks = filter.repositories.map(() => "?").join(", ");
    const states = filter.states ?? [];
    const stateClause = states.length ? ` AND state IN (${states.map(() => "?").join(", ")})` : "";
    const rows = this.db.query(
      `SELECT * FROM jobs WHERE repo IN (${repoMarks})${stateClause} ORDER BY created_at DESC, id DESC LIMIT ?`,
    ).all(...filter.repositories, ...states, filter.limit) as JobRow[];
    return rows.map(toJob);
  }

  /** Stage and timing columns the status view exposes. */
  stageOf(id: string): { stage: string | null; started_at: string | null } | null {
    return this.db.query(`SELECT stage, started_at FROM jobs WHERE id = ?`).get(id) as { stage: string | null; started_at: string | null } | null;
  }
  listByState(state: JobState): Job[] {
    if (!STATES[state]) throw new QueueError(`invalid state ${state}`);
    const rows = this.db.query(`SELECT * FROM jobs WHERE state = ? ORDER BY created_at ASC, id ASC`).all(state) as JobRow[];
    return rows.map(toJob);
  }

  activeJobIds(): string[] {
    const rows = this.db.query(`SELECT id FROM jobs WHERE state IN ('preparing', 'reviewing') ORDER BY created_at ASC, id ASC`).all() as { id: string }[];
    return rows.map(r => r.id);
  }

  allJobs(): Job[] {
    const rows = this.db.query(`SELECT * FROM jobs ORDER BY created_at ASC, id ASC`).all() as JobRow[];
    return rows.map(toJob);
  }


  monthSpendUsd(now: Date): number {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
    const jobs = `job_id IN (SELECT id FROM jobs WHERE created_at >= ? AND created_at < ?)`;
    // lane_runs.model and run_usage.source carry the provider; classify at read time so historical subscription
    // estimates (Claude OAuth `anthropic/…`, Codex, Gemini, Grok) do not consume the monthly budget.
    const lanes = this.db.query(`SELECT model, cost_usd FROM lane_runs WHERE ${jobs}`).all(start, end) as { model: string | null; cost_usd: number | null }[];
    const runs = this.db.query(`SELECT source, cost_usd FROM run_usage WHERE ${jobs}`).all(start, end) as { source: string; cost_usd: number }[];
    // coordinator_usage has no provider/model; its cost_usd is pre-summed and still counted.
    const coord = this.db.query(`SELECT COALESCE(SUM(cost_usd), 0) AS n FROM coordinator_usage WHERE ${jobs}`).get(start, end) as { n: number };
    return Number(coord.n) + sumSpend(lanes).billed + sumSpend(runs).billed;
  }

  get(id: string): Job | null {
    const row = this.db.query(`SELECT * FROM jobs WHERE id = ?`).get(id) as JobRow | null;
    return row ? toJob(row) : null;
  }

  setTerminalHandle(id: string, handle: string | null): Job {
    const ts = this.now().toISOString();
    const r = this.db.run(`UPDATE jobs SET terminal_handle = ?, updated_at = ? WHERE id = ?`, [handle, ts, id]);
    if (r.changes === 0) throw new QueueError(`job not found: ${id}`);
    return this.mustGet(id);
  }

  upsertLaneRun(row: LaneRunRow): void {
    this.db.run(
      `INSERT INTO lane_runs (job_id, lane_id, lane, model, status, latency_ms, input_tokens, output_tokens, cache_tokens, cost_usd, raw_findings)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(job_id, lane_id) DO UPDATE SET
         lane = COALESCE(excluded.lane, lane_runs.lane),
         model = COALESCE(excluded.model, lane_runs.model),
         status = COALESCE(excluded.status, lane_runs.status),
         latency_ms = COALESCE(excluded.latency_ms, lane_runs.latency_ms),
         input_tokens = COALESCE(excluded.input_tokens, lane_runs.input_tokens),
         output_tokens = COALESCE(excluded.output_tokens, lane_runs.output_tokens),
         cache_tokens = COALESCE(excluded.cache_tokens, lane_runs.cache_tokens),
         cost_usd = COALESCE(excluded.cost_usd, lane_runs.cost_usd),
         raw_findings = COALESCE(excluded.raw_findings, lane_runs.raw_findings)`,
      [
        row.job_id,
        row.lane_id,
        row.lane,
        row.model,
        row.status,
        row.latency_ms,
        row.input_tokens,
        row.output_tokens,
        row.cache_tokens,
        row.cost_usd,
        row.raw_findings,
      ],
    );
  }

  upsertCoordinatorUsage(row: CoordinatorUsageRow): void {
    this.db.run(
      `INSERT INTO coordinator_usage (job_id, input_tokens, output_tokens, cache_tokens, cost_usd)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(job_id) DO UPDATE SET
         input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens,
         cache_tokens = excluded.cache_tokens,
         cost_usd = excluded.cost_usd`,
      [row.job_id, row.input_tokens, row.output_tokens, row.cache_tokens, row.cost_usd],
    );
  }

  /**
   * Record the spend sources found after a v2 attempt. Idempotent per paid invocation: a source already recorded (a
   * recovery re-record, or an earlier attempt's log still in the run directory) is never counted again. A source's
   * attempt is the job attempt that made the call; unstamped legacy sources take `attempt`, the recording attempt.
   * Readable sources are always recorded. Only a complete collection marks `attempt` fully recorded (even with no
   * sources), in the same transaction; an incomplete or failed recording leaves it unmarked, so readers keep scanning
   * the run directory.
   */
  recordRunUsage(jobId: string, attempt: number, collection: RunCostCollection): void {
    if (!Number.isInteger(attempt) || attempt < 1) throw new QueueError(`invalid attempt ${attempt} for ${jobId}`);
    const ts = this.now().toISOString();
    const insert = this.db.prepare(
      `INSERT INTO run_usage (job_id, source, invocation, attempt, cost_usd, cost_known, input_tokens, output_tokens, cache_tokens, provider_usage, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(job_id, invocation) DO NOTHING`,
    );
    this.db.transaction(() => {
      for (const s of collection.sources) {
        insert.run(jobId, s.source, s.invocation, s.attempt ?? attempt, s.cost_usd, s.cost_known ? 1 : 0, s.input_tokens, s.output_tokens, s.cache_tokens, s.provider_usage?.length ? JSON.stringify(s.provider_usage) : null, ts);
      }
      if (!collection.complete) return;
      this.db.run(
        `INSERT INTO run_usage_recorded (job_id, attempt) VALUES (?, ?)
         ON CONFLICT(job_id) DO UPDATE SET attempt = MAX(attempt, excluded.attempt)`,
        [jobId, attempt],
      );
    })();
  }

  runUsage(jobId: string): RunUsageRow[] {
    const rows = this.db.query(
      `SELECT job_id, source, invocation, attempt, cost_usd, cost_known, input_tokens, output_tokens, cache_tokens, provider_usage, recorded_at
       FROM run_usage WHERE job_id = ? ORDER BY attempt, source`,
    ).all(jobId) as (Omit<RunUsageRow, "cost_known" | "provider_usage"> & { cost_known: number; provider_usage: string | null })[];
    return rows.map(r => ({
      ...r,
      cost_known: r.cost_known === 1,
      provider_usage: parseProviderUsage(r.provider_usage),
    }));
  }

  /**
   * Provider-attributed summary of this job's recorded run usage. `null` means there is no usable evidence at all
   * (no rows and the current attempt is not fully recorded); an all-zero summary is returned only when complete
   * coverage evidences no usage. Partial coverage keeps the known amounts but marks every bucket as not complete.
   */
  providerCostSummary(jobId: string): ProviderCostSummary | null {
    const job = this.db.query(`SELECT state, attempt FROM jobs WHERE id = ?`).get(jobId) as { state: JobState; attempt: number } | null;
    if (!job) return null;
    const rows = this.runUsage(jobId);
    const recorded = this.db.query(`SELECT attempt FROM run_usage_recorded WHERE job_id = ?`).get(jobId) as { attempt: number } | null;
    const active = job.state === "queued" || job.state === "preparing" || job.state === "reviewing";
    const complete = !active && recorded?.attempt === job.attempt;
    if (rows.length === 0 && !complete) return null;
    return summarizeProviderCosts(rows, complete);
  }

  insertFinding(row: FindingRow): void {
    this.db.run(
      `INSERT INTO findings (job_id, fingerprint, lane_ids, model, survived_verification, priority, posted, inline)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(job_id, fingerprint) DO UPDATE SET
         lane_ids = excluded.lane_ids,
         model = excluded.model,
         survived_verification = excluded.survived_verification,
         priority = excluded.priority,
         posted = excluded.posted,
         inline = excluded.inline`,
      [
        row.job_id,
        row.fingerprint,
        JSON.stringify(row.lane_ids),
        row.model,
        row.survived_verification == null ? null : row.survived_verification ? 1 : 0,
        row.priority,
        row.posted ? 1 : 0,
        row.inline ? 1 : 0,
      ],
    );
  }

  insertFeedback(row: FeedbackRow): void {
    this.db.run(`INSERT INTO feedback (fingerprint, kind, value, at) VALUES (?, ?, ?, ?)`, [
      row.fingerprint,
      row.kind,
      row.value,
      row.at,
    ]);
  }


  lastReviewedSha(repo: string, pr: number): string | null {
    const row = this.db.query(`SELECT last_reviewed_sha FROM pr_heads WHERE repo = ? AND pr = ?`).get(repo, pr) as
      | { last_reviewed_sha: string | null }
      | null;
    return row?.last_reviewed_sha ?? null;
  }
  /** Completed review heads for a PR, including pre-PR reviews on the same base branch. */
  completedReviewHeads(repo: string, pr: number, baseRef?: string): string[] {
    const rows = this.db.query(
      `SELECT j.head_sha
       FROM jobs j
       JOIN review_results r ON r.job_id = j.id
       WHERE j.repo = ? AND j.state = 'completed'
         AND (j.pr = ? OR (j.kind = 'pre_pr' AND (? IS NULL OR j.base_ref = ?)))
       ORDER BY j.updated_at DESC, j.created_at DESC, j.id DESC`,
    ).all(repo, pr, baseRef ?? null, baseRef ?? null) as Array<{ head_sha: string }>;
    const out: string[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (typeof row.head_sha !== "string" || seen.has(row.head_sha)) continue;
      seen.add(row.head_sha);
      out.push(row.head_sha);
    }
    return out;
  }

  setLastReviewed(repo: string, pr: number, sha: string): void {
    this.db.run(
      `INSERT INTO pr_heads (repo, pr, last_reviewed_sha, pending_sha) VALUES (?, ?, ?, NULL)
       ON CONFLICT(repo, pr) DO UPDATE SET last_reviewed_sha = excluded.last_reviewed_sha, pending_sha = NULL`,
      [repo, pr, sha],
    );
  }

  recordPosted(row: Omit<PostedReviewRow, "posted_at" | "completion_comment_id"> & { completion_comment_id: number }): void {
    this.db.run(
      `INSERT INTO posted_reviews (${POSTED_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(job_id) DO UPDATE SET
         review_id = excluded.review_id,
         commit_sha = excluded.commit_sha,
         inline_comment_ids = excluded.inline_comment_ids,
         extra_comment_ids = excluded.extra_comment_ids,
         completion_comment_id = excluded.completion_comment_id,
         posted_at = excluded.posted_at`,
      [
        row.job_id,
        row.review_id,
        row.commit_sha,
        JSON.stringify(row.inline_comment_ids),
        JSON.stringify(row.extra_comment_ids),
        row.completion_comment_id,
        this.now().toISOString(),
      ],
    );
  }

  postedForJob(jobId: string): PostedReviewRow | null {
    const row = this.db.query(`SELECT ${POSTED_COLUMNS} FROM posted_reviews WHERE job_id = ?`).get(jobId) as PostedRawRow | null;
    return row ? toPosted(row) : null;
  }

  postedForPr(repo: string, pr: number): PostedReviewRow[] {
    const rows = this.db.query(
      `SELECT p.job_id, p.review_id, p.commit_sha, p.inline_comment_ids, p.extra_comment_ids, p.completion_comment_id, p.posted_at
       FROM posted_reviews p
       JOIN jobs j ON j.id = p.job_id
       WHERE j.repo = ? AND j.pr = ?
       ORDER BY p.posted_at`,
    ).all(repo, pr) as PostedRawRow[];
    return rows.map(toPosted);
  }


  /** The latest run for this PR head; earlier runs of an explicitly re-reviewed head stay addressable by id. */
  jobBySha(repo: string, pr: number, headSha: string): Job | null {
    const row = this.db.query(
      `SELECT * FROM jobs WHERE kind = 'pull_request' AND repo = ? AND pr = ? AND head_sha = ? ORDER BY run_number DESC LIMIT 1`,
    ).get(repo, pr, headSha) as JobRow | null;
    return row ? toJob(row) : null;
  }

  hasPrJob(repo: string, pr: number): boolean {
    return this.db.query(`SELECT 1 FROM jobs WHERE repo = ? AND pr = ? LIMIT 1`).get(repo, pr) != null;
  }

  /** True when this is the first time we have seen the comment. */
  markCommentSeen(repo: string, key: string): boolean {
    const r = this.db.run(
      `INSERT OR IGNORE INTO processed_comments (repo, comment_key, processed_at) VALUES (?, ?, ?)`,
      [repo, key, this.now().toISOString()],
    );
    return r.changes > 0;
  }

  commentsSince(repo: string): string | null {
    const row = this.db.query(`SELECT comments_since FROM poll_cursors WHERE repo = ?`).get(repo) as
      | { comments_since: string }
      | null;
    return row?.comments_since ?? null;
  }

  setCommentsSince(repo: string, iso: string): void {
    this.db.run(
      `INSERT INTO poll_cursors (repo, comments_since) VALUES (?, ?)
       ON CONFLICT(repo) DO UPDATE SET comments_since = excluded.comments_since`,
      [repo, iso],
    );
  }

  clearQueuedSinceSha(id: string, force_full = false, requested_by?: string | null): Job {
    const job = this.mustGet(id);
    if (job.state !== "queued") throw new QueueError(`cannot clear since_sha in state ${job.state}`);
    this.db.run(`UPDATE jobs SET since_sha = NULL, force_full = ?, requested_by = COALESCE(?, requested_by), updated_at = ? WHERE id = ?`, [force_full ? 1 : 0, requested_by ?? null, this.now().toISOString(), id]);
    return this.mustGet(id);
  }

  /**
   * Re-open a terminal pull-request job at the same SHA on an explicit mention. A `completed` job holds an
   * immutable result and is never re-run in place (`enqueueRerun` makes a new run); pre-PR jobs have no retry path
   * (a repeat returns the recorded outcome).
   */
  requeue(id: string, since_sha: string | null, force_full = false, requested_by?: string | null): Job {
    const job = this.mustGet(id);
    if (job.kind !== "pull_request" || (job.state !== "failed" && job.state !== "skipped" && job.state !== "unavailable")) {
      throw new QueueError(`cannot requeue ${job.kind} ${job.state} job ${id}`);
    }
    this.db.run(
      `UPDATE jobs SET state = 'queued', since_sha = ?, force_full = ?, requested_by = COALESCE(?, requested_by), reason = NULL, terminal_handle = NULL, publication_state = 'none', updated_at = ? WHERE id = ?`,
      [since_sha, force_full ? 1 : 0, requested_by ?? null, this.now().toISOString(), id],
    );
    return this.mustGet(id);
  }


  private mustGet(id: string): Job {
    const job = this.get(id);
    if (!job) throw new QueueError(`job not found: ${id}`);
    return job;
  }

  private transitionUnlocked(id: string, to: JobState, reason?: string): Job {
    if (!STATES[to]) throw new QueueError(`invalid state ${to}`);
    const job = this.mustGet(id);
    if (job.state === to) {
      if (reason !== undefined) {
        this.db.run(`UPDATE jobs SET reason = ?, updated_at = ? WHERE id = ?`, [reason, this.now().toISOString(), id]);
        return this.mustGet(id);
      }
      return job;
    }
    if (!ALLOWED[job.state][to]) throw new QueueError(`illegal transition ${job.state} -> ${to} for ${id}`);
    const ts = this.now().toISOString();
    const nextReason = reason !== undefined ? reason : job.reason;
    this.db.run(`UPDATE jobs SET state = ?, reason = ?, updated_at = ? WHERE id = ?`, [to, nextReason, ts, id]);
    if (to === "preparing") {
      this.db.run("UPDATE jobs SET started_at = COALESCE(started_at, ?), attempt = attempt + 1 WHERE id = ?", [ts, id]);
    }
    return this.mustGet(id);
  }
}

type JobRow = {
  id: string;
  kind: JobKind;
  repo: string;
  pr: number | null;
  head_sha: string;
  base_sha: string | null;
  merge_base_sha: string | null;
  since_sha: string | null;
  force_full: number;
  base_ref: string;
  head_ref: string | null;
  ack_comment_id: number | null;
  ack_comment_kind: "issue" | "review" | null;
  ack_body: string | null;
  title: string | null;
  requested_by: string | null;
  state: JobState;
  reason: string | null;
  publication_state: PublicationState;
  terminal_handle: string | null;
  created_at: string;
  updated_at: string;
  attempt: number;
};

/** Persisted detail JSON: malformed or legacy null values fall back to unknown attribution at read time. */
function parseProviderUsage(raw: string | null): ProviderUsageDetail[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const valid = parsed.filter((detail): detail is ProviderUsageDetail => Boolean(detail) && typeof detail === "object" && typeof (detail as ProviderUsageDetail).family === "string");
    return valid.length > 0 ? valid : null;
  } catch {
    return null;
  }
}

function toJob(row: JobRow): Job {
  return {
    id: row.id,
    kind: row.kind,
    repo: row.repo,
    pr: row.pr,
    head_sha: row.head_sha,
    base_sha: row.base_sha,
    merge_base_sha: row.merge_base_sha,
    since_sha: row.since_sha ?? null,
    force_full: row.force_full === 1,
    base_ref: row.base_ref,
    head_ref: row.head_ref ?? null,
    ack_comment_id: row.ack_comment_id ?? null,
    ack_comment_kind: row.ack_comment_kind === "review" ? "review" : row.ack_comment_kind === "issue" ? "issue" : null,
    ack_body: row.ack_body ?? null,
    title: row.title,
    requested_by: row.requested_by ?? null,
    state: row.state,
    reason: row.reason,
    publication_state: row.publication_state,
    terminal_handle: row.terminal_handle,
    created_at: row.created_at,
    updated_at: row.updated_at,
    attempt: row.attempt,
  };
}

function toPosted(row: PostedRawRow): PostedReviewRow {
  return {
    job_id: row.job_id,
    review_id: row.review_id,
    commit_sha: row.commit_sha,
    inline_comment_ids: JSON.parse(row.inline_comment_ids) as number[],
    extra_comment_ids: JSON.parse(row.extra_comment_ids) as number[],
    completion_comment_id: row.completion_comment_id,
    posted_at: row.posted_at,
  };
}

function migrate(db: Database): void {
  const v = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (v === SCHEMA_VERSION) return;
  if (v > SCHEMA_VERSION) throw new QueueError(`state.db user_version ${v} is newer than ${SCHEMA_VERSION}`);
  db.transaction(() => {
    if (v < 1) {
      db.exec(`
        CREATE TABLE jobs (
          id TEXT PRIMARY KEY,
          repo TEXT NOT NULL,
          pr INTEGER NOT NULL,
          head_sha TEXT NOT NULL,
          base_ref TEXT NOT NULL,
          state TEXT NOT NULL,
          reason TEXT,
          terminal_handle TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(repo, pr, head_sha)
        );
        CREATE INDEX jobs_state ON jobs(state);
        CREATE INDEX jobs_repo_pr ON jobs(repo, pr);
        CREATE TABLE lane_runs (
          job_id TEXT NOT NULL REFERENCES jobs(id),
          lane_id TEXT NOT NULL,
          lane TEXT NOT NULL,
          model TEXT,
          status TEXT,
          latency_ms INTEGER,
          input_tokens INTEGER,
          output_tokens INTEGER,
          cache_tokens INTEGER,
          cost_usd REAL,
          raw_findings TEXT,
          PRIMARY KEY (job_id, lane_id)
        );
        CREATE TABLE findings (
          job_id TEXT NOT NULL REFERENCES jobs(id),
          fingerprint TEXT NOT NULL,
          lane_ids TEXT NOT NULL,
          model TEXT,
          survived_verification INTEGER,
          priority TEXT,
          posted INTEGER NOT NULL DEFAULT 0,
          inline INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (job_id, fingerprint)
        );
        CREATE TABLE feedback (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          fingerprint TEXT NOT NULL,
          kind TEXT NOT NULL,
          value TEXT,
          at TEXT NOT NULL
        );
        CREATE INDEX feedback_fp ON feedback(fingerprint);
        CREATE TABLE coordinator_usage (
          job_id TEXT PRIMARY KEY REFERENCES jobs(id),
          input_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL,
          cache_tokens INTEGER NOT NULL,
          cost_usd REAL
        );
      `);
    }
    if (v < 2) {
      db.exec(`ALTER TABLE jobs ADD COLUMN since_sha TEXT`);
      db.exec(`
        CREATE TABLE pr_heads (
          repo TEXT NOT NULL,
          pr INTEGER NOT NULL,
          last_reviewed_sha TEXT,
          pending_sha TEXT,
          PRIMARY KEY (repo, pr)
        )
      `);
      db.exec(`
        INSERT INTO pr_heads (repo, pr, last_reviewed_sha, pending_sha)
        SELECT repo, pr, head_sha, NULL FROM jobs
        WHERE state = 'posted'
          AND updated_at = (
            SELECT MAX(j2.updated_at) FROM jobs j2
            WHERE j2.repo = jobs.repo AND j2.pr = jobs.pr AND j2.state = 'posted'
          )
      `);
    }
    if (v < 3) {
      db.exec(`
        CREATE TABLE processed_comments (
          repo TEXT NOT NULL,
          comment_key TEXT NOT NULL,
          processed_at TEXT NOT NULL,
          PRIMARY KEY (repo, comment_key)
        );
        CREATE TABLE poll_cursors (
          repo TEXT PRIMARY KEY,
          comments_since TEXT NOT NULL
        );
      `);
    }
    if (v < 4) {
      db.exec(`
        CREATE TABLE posted_reviews (
          job_id TEXT PRIMARY KEY REFERENCES jobs(id),
          review_id INTEGER NOT NULL,
          commit_sha TEXT NOT NULL,
          inline_comment_ids TEXT NOT NULL,
          extra_comment_ids TEXT NOT NULL,
          posted_at TEXT NOT NULL
        );
        CREATE INDEX posted_reviews_sha ON posted_reviews(commit_sha);
      `);
    }
    if (v < 5) {
      const columns = new Set((db.query("PRAGMA table_info(jobs)").all() as { name: string }[]).map(row => row.name));
      for (const name of ["stage", "stage_detail", "stage_started_at", "started_at", "title"]) {
        if (!columns.has(name)) db.exec(`ALTER TABLE jobs ADD COLUMN ${name} TEXT`);
      }
    }
    if (v < 6) {
      const columns = new Set((db.query("PRAGMA table_info(jobs)").all() as { name: string }[]).map(row => row.name));
      if (!columns.has("force_full")) db.exec("ALTER TABLE jobs ADD COLUMN force_full INTEGER NOT NULL DEFAULT 0");
    }
    if (v < 7) {
      const columns = new Set((db.query("PRAGMA table_info(posted_reviews)").all() as { name: string }[]).map(row => row.name));
      if (!columns.has("completion_comment_id")) db.exec("ALTER TABLE posted_reviews ADD COLUMN completion_comment_id INTEGER");
    }
    if (v < 8) {
      // Rebuild jobs: nullable pr, job kind, pre-PR base, resolved merge-base, separate publication state.
      // Legacy `posted` rows have no stored result; they become `unavailable`, never `completed`.
      db.exec(`
        CREATE TABLE jobs_v8 (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('pre_pr', 'pull_request')),
          repo TEXT NOT NULL,
          pr INTEGER,
          head_sha TEXT NOT NULL,
          base_sha TEXT,
          merge_base_sha TEXT,
          since_sha TEXT,
          force_full INTEGER NOT NULL DEFAULT 0,
          base_ref TEXT NOT NULL,
          title TEXT,
          state TEXT NOT NULL,
          reason TEXT,
          publication_state TEXT NOT NULL DEFAULT 'none',
          terminal_handle TEXT,
          stage TEXT,
          stage_detail TEXT,
          stage_started_at TEXT,
          started_at TEXT,
          created_at TEXT NOT NULL,
          attempt INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          CHECK ((kind = 'pull_request' AND pr IS NOT NULL) OR (kind = 'pre_pr' AND pr IS NULL AND base_sha IS NOT NULL))
        );
        INSERT INTO jobs_v8 (id, kind, repo, pr, head_sha, base_sha, merge_base_sha, since_sha, force_full, base_ref, title, state, reason,
                             publication_state, terminal_handle, stage, stage_detail, stage_started_at, started_at, created_at, updated_at, attempt)
        SELECT id, 'pull_request', repo, pr, head_sha, NULL, NULL, since_sha, force_full, base_ref, title,
               CASE WHEN state = 'posted' THEN 'unavailable' ELSE state END,
               CASE WHEN state = 'posted' THEN 'legacy-result-unavailable' ELSE reason END,
               CASE WHEN EXISTS (SELECT 1 FROM posted_reviews p WHERE p.job_id = jobs.id) THEN 'posted' ELSE 'none' END,
               terminal_handle, stage, stage_detail, stage_started_at, started_at, created_at, updated_at,
               CASE WHEN state = 'queued' THEN 0 ELSE 1 END
        FROM jobs;
        DROP TABLE jobs;
        ALTER TABLE jobs_v8 RENAME TO jobs;
        CREATE INDEX jobs_state ON jobs(state);
        CREATE INDEX jobs_repo_pr ON jobs(repo, pr);
        CREATE UNIQUE INDEX jobs_pull_request_identity ON jobs(repo, pr, head_sha) WHERE kind = 'pull_request';
        CREATE UNIQUE INDEX jobs_pre_pr_identity ON jobs(repo, head_sha, base_sha) WHERE kind = 'pre_pr';
        CREATE TABLE review_results (
          job_id TEXT PRIMARY KEY REFERENCES jobs(id),
          schema_version INTEGER NOT NULL,
          review_json TEXT NOT NULL,
          summary_markdown TEXT NOT NULL,
          completed_at TEXT NOT NULL
        );
        CREATE TABLE run_usage (
          job_id TEXT NOT NULL REFERENCES jobs(id),
          source TEXT NOT NULL,
          -- The paid call: a stamped log path or stage#j<attempt>; legacy unstamped files use path@sha256.
          invocation TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          cost_usd REAL NOT NULL,
          -- 0 when part of this source's spend was not reported; cost_usd then holds only the reported part.
          cost_known INTEGER NOT NULL,
          input_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL,
          cache_tokens INTEGER NOT NULL,
          recorded_at TEXT NOT NULL,
          PRIMARY KEY (job_id, invocation)
        );
      `);
      const broken = db.query("PRAGMA foreign_key_check").all();
      if (broken.length) throw new QueueError(`v8 migration left ${broken.length} dangling foreign keys`);
    }
    if (v < 9) {
      // Several runs per pull-request head: an explicit full re-review of a completed head is a new run.
      const columns = new Set((db.query("PRAGMA table_info(jobs)").all() as { name: string }[]).map(row => row.name));
      if (!columns.has("run_number")) db.exec("ALTER TABLE jobs ADD COLUMN run_number INTEGER NOT NULL DEFAULT 1");
      db.exec(`
        DROP INDEX IF EXISTS jobs_pull_request_identity;
        CREATE UNIQUE INDEX jobs_pull_request_identity ON jobs(repo, pr, head_sha, run_number) WHERE kind = 'pull_request';
      `);
    }
    if (v < 10) {
      // Latest job attempt whose run-directory spend is fully in run_usage. No row (legacy jobs, failed recording)
      // means unknown: readers must still scan the run directory.
      db.exec(`
        CREATE TABLE IF NOT EXISTS run_usage_recorded (
          job_id TEXT PRIMARY KEY REFERENCES jobs(id),
          attempt INTEGER NOT NULL
        );
      `);
    }
    if (v < 11) {
      db.exec("ALTER TABLE jobs ADD COLUMN requested_by TEXT");
    }
    if (v < 12) {
      db.exec("DROP INDEX IF EXISTS jobs_pre_pr_identity");
      db.exec("CREATE UNIQUE INDEX jobs_pre_pr_identity ON jobs(repo, head_sha, base_sha, run_number) WHERE kind = 'pre_pr'");
    }
    if (v < 13) {
      // Durable per-call provider evidence; legacy rows stay NULL and are summarized as unknown attribution.
      db.exec("ALTER TABLE run_usage ADD COLUMN provider_usage TEXT");
    }
    if (v < 14) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS finding_memory (
          repo TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          file TEXT NOT NULL,
          line INTEGER,
          title TEXT NOT NULL,
          outcome TEXT NOT NULL,
          reason TEXT,
          first_raised_pr INTEGER,
          source_pr INTEGER,
          source_job_id TEXT NOT NULL,
          html_url TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (repo, fingerprint)
        );
        CREATE INDEX IF NOT EXISTS finding_memory_repo ON finding_memory(repo);
      `);
    }
    if (v < 15) {
      const cols = new Set((db.query("PRAGMA table_info(jobs)").all() as { name: string }[]).map(c => c.name));
      if (!cols.has("head_ref")) db.exec("ALTER TABLE jobs ADD COLUMN head_ref TEXT");
      if (!cols.has("ack_comment_id")) db.exec("ALTER TABLE jobs ADD COLUMN ack_comment_id INTEGER");
      if (!cols.has("ack_comment_kind")) db.exec("ALTER TABLE jobs ADD COLUMN ack_comment_kind TEXT");
      if (!cols.has("ack_body")) db.exec("ALTER TABLE jobs ADD COLUMN ack_body TEXT");
    }
    if (v < 16) {
      db.exec("CREATE TABLE IF NOT EXISTS go_usage (id INTEGER PRIMARY KEY CHECK(id = 1), reading TEXT, failure_at TEXT, failure_reason TEXT)");
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  })();
}
