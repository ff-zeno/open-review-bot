import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jobId } from "../lib/config.ts";
import type { Job, Review } from "../lib/types.ts";
import { QueueError, QueueStore, type StoredResult } from "./store.ts";

function store(concurrency = 2, start = "2026-03-15T12:00:00.000Z"): { q: QueueStore; tick: () => Date } {
  let t = Date.parse(start);
  const tick = () => {
    t += 1000;
    return new Date(t);
  };
  return { q: new QueueStore(":memory:", concurrency, tick), tick };
}

const repo = "acme/example-service";

function result(jobId: string, headSha: string): StoredResult {
  const review: Review = { schema_version: 1, job_id: jobId, head_sha: headSha, walkthrough: ["w"], lanes: [], findings: [], dropped: [] };
  return { schema_version: 1, review, summary_markdown: "## Review\n", completed_at: "2026-03-15T12:30:00.000Z" };
}

describe("QueueStore", () => {
  test("enqueue is idempotent and supersedes older queued SHAs", () => {
    const { q } = store();
    const a = q.enqueue({ repo, pr: 10, head_sha: "aaa111aaa111ffff", base_ref: "develop" });
    expect(a.inserted).toBe(true);
    const again = q.enqueue({ repo, pr: 10, head_sha: "aaa111aaa111ffff", base_ref: "develop" });
    expect(again.inserted).toBe(false);
    expect(again.superseded).toBe(0);
    expect(again.job.id).toBe(a.job.id);

    const b = q.enqueue({ repo, pr: 10, head_sha: "bbb222bbb222ffff", base_ref: "develop" });
    expect(b.inserted).toBe(true);
    expect(b.superseded).toBe(1);
    expect(q.get(a.job.id)?.state).toBe("skipped");
    expect(q.get(a.job.id)?.reason).toBe("superseded");
    expect(q.listByState("queued").map(j => j.id)).toEqual([b.job.id]);
  });

  test("does not supersede a job that has left queued", () => {
    const { q } = store();
    const a = q.enqueue({ repo, pr: 1, head_sha: "aaa111aaa111ffff", base_ref: "develop" });
    q.transition(a.job.id, "preparing");
    q.enqueue({ repo, pr: 1, head_sha: "bbb222bbb222ffff", base_ref: "develop" });
    expect(q.get(a.job.id)?.state).toBe("preparing");
  });

  test("enforces allowed transitions", () => {
    const { q } = store();
    const { job } = q.enqueue({ repo, pr: 2, head_sha: "ccc333ccc333ffff", base_ref: "master" });
    expect(() => q.transition(job.id, "reviewing")).toThrow(QueueError);
    q.transition(job.id, "preparing");
    q.transition(job.id, "reviewing");
    q.complete(job.id, result(job.id, job.head_sha));
    expect(() => q.transition(job.id, "queued")).toThrow(/illegal transition completed -> queued/);
    expect(q.get(job.id)?.state).toBe("completed");
  });

  test("a stored result must name the outer job and its pinned head", () => {
    const { q } = store();
    const { job } = q.enqueuePrePr({ repo, head_sha: "a".repeat(40), base_sha: "b".repeat(40), base_ref: "main", title: null }, 5) as { job: Job };
    q.transition(job.id, "preparing");
    q.transition(job.id, "reviewing");
    expect(() => q.complete(job.id, result("other-job", job.head_sha))).toThrow(QueueError);
    expect(() => q.complete(job.id, result(job.id, "c".repeat(40)))).toThrow(QueueError);
    expect(q.get(job.id)?.state).toBe("reviewing");
    expect(q.resultFor(job.id)).toBeNull();
    q.complete(job.id, result(job.id, job.head_sha));
    expect(q.resultFor(job.id)?.review.job_id).toBe(job.id);
  });

  test("queued can skip or fail; terminal states cannot move", () => {
    const { q } = store();
    const skip = q.enqueue({ repo, pr: 3, head_sha: "skipskipskipskip", base_ref: "develop" }).job;
    q.transition(skip.id, "skipped", "not interesting");
    expect(q.get(skip.id)?.state).toBe("skipped");
    expect(() => q.transition(skip.id, "queued")).toThrow(/illegal transition skipped -> queued/);

    const fail = q.enqueue({ repo, pr: 4, head_sha: "failfailfailfail", base_ref: "develop" }).job;
    q.transition(fail.id, "failed", "boom");
    expect(q.get(fail.id)?.state).toBe("failed");
    expect(q.get(fail.id)?.reason).toBe("boom");
    expect(() => q.complete(fail.id, result(fail.id, fail.head_sha))).toThrow(/illegal transition failed -> completed/);
  });

  test("preparing may skip or fail; reviewing may fail or skip", () => {
    const { q } = store();
    const a = q.enqueue({ repo, pr: 5, head_sha: "prepprepprepprep", base_ref: "develop" }).job;
    q.transition(a.id, "preparing");
    q.transition(a.id, "skipped", "prepare skipped");
    expect(q.get(a.id)?.state).toBe("skipped");

    const b = q.enqueue({ repo, pr: 6, head_sha: "revwrevwrevwrevw", base_ref: "develop" }).job;
    q.transition(b.id, "preparing");
    q.transition(b.id, "reviewing");
    q.transition(b.id, "failed", "coordinator died");
    expect(q.get(b.id)?.state).toBe("failed");

    const c = q.enqueue({ repo, pr: 7, head_sha: "rev2rev2rev2rev2", base_ref: "develop" }).job;
    q.transition(c.id, "preparing");
    q.transition(c.id, "reviewing");
    q.transition(c.id, "skipped", "shadow skip");
    expect(q.get(c.id)?.state).toBe("skipped");
  });

  test("claimNext is FIFO among queued jobs", () => {
    const { q } = store(1);
    const a = q.enqueue({ repo, pr: 1, head_sha: "aaa111aaa111ffff", base_ref: "develop" });
    const b = q.enqueue({ repo, pr: 2, head_sha: "bbb222bbb222ffff", base_ref: "develop" });
    expect(q.claimNext()?.id).toBe(a.job.id);
    expect(q.claimNext()).toBeNull();
    q.transition(a.job.id, "failed", "x");
    expect(q.claimNext()?.id).toBe(b.job.id);
  });

  test("concurrency of 1 blocks a second claim", () => {
    const { q } = store(1);
    q.enqueue({ repo, pr: 1, head_sha: "aaa111aaa111ffff", base_ref: "develop" });
    q.enqueue({ repo, pr: 2, head_sha: "bbb222bbb222ffff", base_ref: "develop" });
    expect(q.claimNext()).not.toBeNull();
    expect(q.claimNext()).toBeNull();
  });

  test("claimNext respects concurrency of preparing+reviewing", () => {
    const { q } = store(2);
    const a = q.enqueue({ repo, pr: 1, head_sha: "aaa111aaa111ffff", base_ref: "develop" });
    const b = q.enqueue({ repo, pr: 2, head_sha: "bbb222bbb222ffff", base_ref: "develop" });
    const c = q.enqueue({ repo, pr: 3, head_sha: "ccc333ccc333ffff", base_ref: "develop" });
    expect(q.claimNext()?.id).toBe(a.job.id);
    expect(q.claimNext()?.id).toBe(b.job.id);
    expect(q.claimNext()).toBeNull();
    expect(q.activeJobIds()).toEqual([a.job.id, b.job.id]);
    q.transition(a.job.id, "reviewing");
    expect(q.claimNext()).toBeNull();
    q.complete(a.job.id, result(a.job.id, a.job.head_sha));
    expect(q.claimNext()?.id).toBe(c.job.id);
    expect(q.get(a.job.id)?.state).toBe("completed");
    expect(q.get(c.job.id)?.state).toBe("preparing");
  });

  test("monthSpendUsd sums lane and coordinator cost in the UTC month", () => {
    const { q } = store(2, "2026-03-15T12:00:00.000Z");
    const { job } = q.enqueue({ repo, pr: 9, head_sha: "ddd444ddd444ffff", base_ref: "develop" });
    expect(job.id).toBe(jobId(repo, 9, "ddd444ddd444ffff"));
    q.upsertLaneRun({
      job_id: job.id,
      lane_id: "security",
      lane: "security",
      model: "m",
      status: "completed",
      latency_ms: 10,
      input_tokens: 1,
      output_tokens: 1,
      cache_tokens: 0,
      cost_usd: 1.25,
      raw_findings: null,
    });
    q.upsertCoordinatorUsage({
      job_id: job.id,
      input_tokens: 2,
      output_tokens: 2,
      cache_tokens: 0,
      cost_usd: 0.75,
    });
    expect(q.monthSpendUsd(new Date("2026-03-20T00:00:00.000Z"))).toBe(2);
    expect(q.monthSpendUsd(new Date("2026-04-01T00:00:00.000Z"))).toBe(0);
  });

  test("concurrency below 1 is rejected", () => {
    expect(() => new QueueStore(":memory:", 0)).toThrow(/concurrency must be >= 1/);
  });

  test("claimNext on an empty queue is null", () => {
    const { q } = store();
    expect(q.claimNext()).toBeNull();
  });

  test("same-state transition with a reason updates the reason", () => {
    const { q } = store();
    const { job } = q.enqueue({ repo, pr: 11, head_sha: "eeeeeeeeeeeeeeee", base_ref: "develop" });
    q.transition(job.id, "queued", "waiting");
    expect(q.get(job.id)?.state).toBe("queued");
    expect(q.get(job.id)?.reason).toBe("waiting");
  });

  test("monthSpendUsd includes the first UTC instant of the month", () => {
    const q = new QueueStore(":memory:", 2, () => new Date("2026-03-01T00:00:00.000Z"));
    const { job } = q.enqueue({ repo, pr: 12, head_sha: "fff000fff000ffff", base_ref: "develop" });
    q.upsertLaneRun({
      job_id: job.id,
      lane_id: "security",
      lane: "security",
      model: "m",
      status: "completed",
      latency_ms: 1,
      input_tokens: 1,
      output_tokens: 1,
      cache_tokens: 0,
      cost_usd: 4,
      raw_findings: null,
    });
    expect(q.monthSpendUsd(new Date("2026-03-01T00:00:00.000Z"))).toBe(4);
    expect(q.monthSpendUsd(new Date("2026-02-01T00:00:00.000Z"))).toBe(0);
  });

  test("monthSpendUsd includes a job created on the last UTC day of the month", () => {
    const q = new QueueStore(":memory:", 2, () => new Date("2026-03-31T12:00:00.000Z"));
    const { job } = q.enqueue({ repo, pr: 13, head_sha: "abc000abc000ffff", base_ref: "develop" });
    q.upsertLaneRun({
      job_id: job.id,
      lane_id: "security",
      lane: "security",
      model: "m",
      status: "completed",
      latency_ms: 1,
      input_tokens: 1,
      output_tokens: 1,
      cache_tokens: 0,
      cost_usd: 3,
      raw_findings: null,
    });
    expect(q.monthSpendUsd(new Date("2026-03-31T00:00:00.000Z"))).toBe(3);
    expect(q.monthSpendUsd(new Date("2026-04-01T00:00:00.000Z"))).toBe(0);
  });

  test("persists since_sha on incremental enqueue and keeps same-SHA dedupe", () => {
    const { q } = store();
    const since = "56db739aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const head = "e0b12debbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const a = q.enqueue({ repo, pr: 1643, head_sha: head, base_ref: "develop", since_sha: since });
    expect(a.inserted).toBe(true);
    expect(a.job.since_sha).toBe(since);
    const again = q.enqueue({ repo, pr: 1643, head_sha: head, base_ref: "develop", since_sha: "other" });
    expect(again.inserted).toBe(false);
    expect(again.job.since_sha).toBe(since);
  });

  test("records last reviewed head", () => {
    const { q } = store();
    expect(q.lastReviewedSha(repo, 1643)).toBeNull();
    q.setLastReviewed(repo, 1643, "56db739aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(q.lastReviewedSha(repo, 1643)).toBe("56db739aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    q.setLastReviewed(repo, 1643, "e0b12debbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(q.lastReviewedSha(repo, 1643)).toBe("e0b12debbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  });

  test("migrates v1 state.db with since_sha and last reviewed backfill", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flux-queue-"));
    const path = join(dir, "state.db");
    try {
      const db = new Database(path, { create: true });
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
        PRAGMA user_version = 1;
      `);
      const sha = "56db739aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const id = jobId(repo, 1643, sha);
      db.run(
        `INSERT INTO jobs (id, repo, pr, head_sha, base_ref, state, reason, terminal_handle, created_at, updated_at)
         VALUES (?, ?, 1643, ?, 'develop', 'posted', 'shadow', NULL, '2026-03-15T12:00:00.000Z', '2026-03-15T12:00:00.000Z')`,
        [id, repo, sha],
      );
      db.close();
      const q = new QueueStore(path, 2);
      expect(q.get(id)?.since_sha).toBeNull();
      expect(q.lastReviewedSha(repo, 1643)).toBe(sha);
      expect(q.markCommentSeen(repo, "issue:1")).toBe(true);
      q.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Legacy successful rows have no stored validated result: they surface as unavailable, never completed.
  test("v6 state.db migrates posted rows to unavailable and keeps publication evidence", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flux-queue-"));
    const path = join(dir, "state.db");
    try {
      const sha = "56db739aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const db = new Database(path, { create: true });
      db.exec(await Bun.file(join(import.meta.dir, "fixtures", "v6-schema.sql")).text());
      const insert = db.prepare(
        `INSERT INTO jobs (id, repo, pr, head_sha, base_ref, state, reason, terminal_handle, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'develop', ?, ?, NULL, '2026-03-15T12:00:00.000Z', '2026-03-15T12:00:00.000Z')`,
      );
      insert.run("old-1643", repo, 1643, sha, "posted", "live");
      insert.run("shadow-1645", repo, 1645, sha, "posted", "shadow");
      insert.run("failed-1646", repo, 1646, sha, "failed", "boom");
      insert.run("fresh-1644", repo, 1644, sha, "reviewing", null);
      db.run(
        `INSERT INTO posted_reviews (job_id, review_id, commit_sha, inline_comment_ids, extra_comment_ids, posted_at)
         VALUES ('old-1643', 80, ?, '[11]', '[501]', '2026-03-15T12:00:00.000Z')`,
        [sha],
      );
      db.close();
      const q = new QueueStore(path, 2);
      expect(q.get("old-1643")).toMatchObject({ kind: "pull_request", state: "unavailable", reason: "legacy-result-unavailable", publication_state: "posted" });
      expect(q.get("shadow-1645")).toMatchObject({ state: "unavailable", reason: "legacy-result-unavailable", publication_state: "none" });
      expect(q.get("failed-1646")).toMatchObject({ state: "failed", reason: "boom", attempt: 1 });
      // A job in flight across the upgrade is on its first attempt, so its spend can still be recorded.
      expect(q.get("fresh-1644")?.attempt).toBe(1);
      expect(q.resultFor("old-1643")).toBeNull();
      expect(q.postedForJob("old-1643")?.completion_comment_id).toBeNull();
      expect(q.postedForJob("old-1643")?.inline_comment_ids).toEqual([11]);
      q.recordPosted({ job_id: "fresh-1644", review_id: 90, commit_sha: sha, inline_comment_ids: [], extra_comment_ids: [], completion_comment_id: 777 });
      expect(q.postedForPr(repo, 1644)[0]?.completion_comment_id).toBe(777);
      // The upgraded identity index admits a second run of a completed head.
      q.complete("fresh-1644", result("fresh-1644", sha));
      expect(q.enqueueRerun({ repo, pr: 1644, head_sha: sha, base_ref: "develop" }).job.id).toBe(jobId(repo, 1644, sha, 2));
      expect(q.get("fresh-1644")?.state).toBe("completed");
      q.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // case: MACK-012
  test("a re-review of a completed head is a new job; the completed job and its result are untouched", () => {
    const { q } = store();
    const head = "f00d".repeat(10);
    const first = q.enqueue({ repo, pr: 12, head_sha: head, base_ref: "develop", since_sha: "a".repeat(40) }).job;
    q.transition(first.id, "preparing");
    q.transition(first.id, "reviewing");
    q.complete(first.id, result(first.id, head));
    const before = { job: q.get(first.id), result: q.resultFor(first.id) };

    const rerun = q.enqueueRerun({ repo, pr: 12, head_sha: head, base_sha: "b".repeat(40), base_ref: "develop", title: "t" });
    expect(rerun.inserted).toBe(true);
    expect(rerun.job).toMatchObject({ id: jobId(repo, 12, head, 2), state: "queued", force_full: true, since_sha: null, base_sha: "b".repeat(40) });
    expect({ job: q.get(first.id), result: q.resultFor(first.id) }).toEqual(before);

    // Normal dedupe now answers with the latest run, so a submission or auto intake does not add a third.
    expect(q.enqueue({ repo, pr: 12, head_sha: head, base_ref: "develop" })).toMatchObject({ inserted: false, job: { id: rerun.job.id } });
    expect(q.jobBySha(repo, 12, head)?.id).toBe(rerun.job.id);
    // Only a completed latest run can be re-reviewed; the queued run 2 cannot spawn run 3.
    expect(() => q.enqueueRerun({ repo, pr: 12, head_sha: head, base_ref: "develop" })).toThrow(QueueError);

    q.transition(rerun.job.id, "preparing");
    q.transition(rerun.job.id, "reviewing");
    q.complete(rerun.job.id, result(rerun.job.id, head));
    expect(q.enqueueRerun({ repo, pr: 12, head_sha: head, base_ref: "develop" }).job.id).toBe(jobId(repo, 12, head, 3));
    expect(q.resultFor(rerun.job.id)?.review.job_id).toBe(rerun.job.id);
  });

  test("a re-review is refused when the head has no completed job", () => {
    const { q } = store();
    const head = "beef".repeat(10);
    expect(() => q.enqueueRerun({ repo, pr: 13, head_sha: head, base_ref: "develop" })).toThrow(QueueError);
    const failed = q.enqueue({ repo, pr: 13, head_sha: head, base_ref: "develop" }).job;
    q.transition(failed.id, "failed", "boom");
    expect(() => q.enqueueRerun({ repo, pr: 13, head_sha: head, base_ref: "develop" })).toThrow(QueueError);
    expect(q.get(failed.id)?.state).toBe("failed");
  });

  test("marks a comment seen only once", () => {
    const { q } = store();
    expect(q.markCommentSeen(repo, "issue:9")).toBe(true);
    expect(q.markCommentSeen(repo, "issue:9")).toBe(false);
  });

  test("clears since_sha on a queued job and requeues a skipped job as full", () => {
    const { q } = store();
    const head = "e0b12debbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const a = q.enqueue({ repo, pr: 10, head_sha: head, base_ref: "develop", since_sha: "56db739aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
    expect(q.clearQueuedSinceSha(a.job.id).since_sha).toBeNull();
    q.transition(a.job.id, "preparing");
    q.transition(a.job.id, "reviewing");
    q.transition(a.job.id, "skipped", "head_rewritten");
    const again = q.requeue(a.job.id, null);
    expect(again.state).toBe("queued");
    expect(again.since_sha).toBeNull();
  });

  // case: MRA-001
  // case: MRA-003
  // case: MRA-004
  test("pre-PR insert records requested_by and a duplicate keeps the original", () => {
    const { q } = store();
    const head = "a".repeat(40);
    const base = "b".repeat(40);
    const first = q.enqueuePrePr({ repo, head_sha: head, base_sha: base, base_ref: "main", title: null, requested_by: "writer" }, 5);
    if ("busy" in first) throw new Error("busy");
    expect(first.inserted).toBe(true);
    expect(first.job.requested_by).toBe("writer");
    const again = q.enqueuePrePr({ repo, head_sha: head, base_sha: base, base_ref: "main", title: "later", requested_by: "sam" }, 5);
    if ("busy" in again) throw new Error("busy");
    expect(again.inserted).toBe(false);
    expect(again.job.id).toBe(first.job.id);
    expect(again.job.requested_by).toBe("writer");
    expect(q.get(first.job.id)?.requested_by).toBe("writer");
    const pr = q.enqueue({ repo, pr: 3, head_sha: head, base_sha: base, base_ref: "main" });
    expect(pr).toMatchObject({ inserted: false, job: { id: first.job.id, requested_by: "writer" } });
  });
  test("deduplicates across PR and pre-PR completed results, retries failed heads, and force keeps old evidence", () => {
    const { q } = store();
    const head = "c".repeat(40), base = "d".repeat(40);
    const input = { repo, head_sha: head, base_sha: base, base_ref: "main", title: null, requested_by: "ada" };
    const first = q.enqueuePrePr(input, 5);
    if ("busy" in first) throw new Error("busy");
    q.transition(first.job.id, "preparing");
    q.transition(first.job.id, "failed", "transport");
    expect(q.findReusableReview(repo, head)).toBeUndefined();
    const retry = q.enqueuePrePr(input, 5);
    if ("busy" in retry) throw new Error("busy");
    expect(retry.inserted).toBe(true);
    expect(retry.job.id).not.toBe(first.job.id);
    q.transition(retry.job.id, "preparing");
    q.transition(retry.job.id, "reviewing");
    q.complete(retry.job.id, result(retry.job.id, head));
    const reused = q.enqueue({ repo, pr: 4, head_sha: head, base_ref: "main", requested_by: "sam" });
    expect(reused).toMatchObject({ inserted: false, job: { id: retry.job.id, requested_by: "ada" } });
    const forced = q.enqueue({ repo, pr: 4, head_sha: head, base_ref: "main", requested_by: "sam", force: true });
    expect(forced).toMatchObject({ inserted: true, job: { requested_by: "sam" } });
    expect(q.resultFor(retry.job.id)).toEqual(result(retry.job.id, head));
    expect(q.enqueuePrePr(input, 5)).toMatchObject({ inserted: false, job: { id: forced.job.id } });
    q.close();
  });
  test("v11 migration preserves pre-PR results and admits forced runs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flux-review-queue-"));
    const path = join(dir, "queue.db");
    const input = { repo, head_sha: "e".repeat(40), base_sha: "f".repeat(40), base_ref: "main", title: null };
    let q = new QueueStore(path, 2);
    try {
      const first = q.enqueuePrePr(input, 5);
      if ("busy" in first) throw new Error("busy");
      q.transition(first.job.id, "preparing");
      q.transition(first.job.id, "reviewing");
      const saved = result(first.job.id, input.head_sha);
      q.complete(first.job.id, saved);
      q.close();
      const db = new Database(path);
      // v11 predates the v13 provider_usage column; strip it so the v13 ALTER is a real migration, not a duplicate.
      db.exec("ALTER TABLE run_usage DROP COLUMN provider_usage");
      db.exec("DROP INDEX jobs_pre_pr_identity");
      db.exec("CREATE UNIQUE INDEX jobs_pre_pr_identity ON jobs(repo, head_sha, base_sha) WHERE kind = 'pre_pr'");
      db.exec("PRAGMA user_version = 11");
      db.close();
      q = new QueueStore(path, 2);
      expect(q.resultFor(first.job.id)).toEqual(saved);
      const forced = q.enqueuePrePr({ ...input, force: true }, 5);
      if ("busy" in forced) throw new Error("busy");
      expect(forced.inserted).toBe(true);
      expect(forced.job.id).not.toBe(first.job.id);
      expect(q.get(first.job.id)?.base_sha).toBe(input.base_sha);
    } finally {
      q.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("v12 run_usage rows gain a nullable provider detail column without losing spend", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flux-review-queue-"));
    const path = join(dir, "queue.db");
    let q = new QueueStore(path, 2);
    try {
      const { job } = q.enqueue({ repo, pr: 77, head_sha: "d".repeat(40), base_ref: "main" });
      q.claimNext();
      // case: PCO-007
      q.recordRunUsage(job.id, 1, {
        complete: true,
        sources: [{
          source: "plain.j1.a1.jsonl",
          invocation: "plain.j1.a1.jsonl",
          attempt: 1,
          cost_usd: 0.5,
          cost_known: true,
          input_tokens: 10,
          output_tokens: 2,
          cache_tokens: 0,
          provider_usage: [{
            family: "ds", provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", response_id: null,
            occurred_at: null, outcome: "success", service_tier: null, input_tokens: 10, cache_read_tokens: 0,
            cache_write_tokens: 0, output_tokens: 2, cost_usd: 0.5, cost_known: true, cost_basis: "token_estimate",
            subscription_tokens: 0, subscription_cost_usd: 0,
          }],
        }],
      });
      q.transition(job.id, "failed", "error");
      q.close();
      const db = new Database(path);
      db.exec("ALTER TABLE run_usage DROP COLUMN provider_usage");
      db.exec("PRAGMA user_version = 12");
      db.close();
      q = new QueueStore(path, 2);
      const [row] = q.runUsage(job.id);
      expect(row?.cost_usd).toBeCloseTo(0.5, 10);
      expect(row?.provider_usage).toBeNull();
      // Legacy detail columns are gone, so the durable amount stays but is attributed as unknown rather than guessed.
      const summary = q.providerCostSummary(job.id)!;
      expect(summary.unknown.cost_usd).toBeCloseTo(0.5, 10);
      expect(summary.unknown.cost_known).toBe(true);
      // Legacy unattributed tokens could be Anthropic subscription usage; absence of a Sub tick is unproven.
      expect(summary.anthropic_subscription_used).toBeNull();
    } finally {
      q.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("persists head_ref and the acknowledgement comment", () => {
    const { q } = store();
    const { job } = q.enqueue({ repo, pr: 20, head_sha: "headheadheadhead", base_ref: "develop", head_ref: "feature" });
    expect(q.get(job.id)?.head_ref).toBe("feature");
    q.setAckComment(job.id, { id: 88, kind: "issue", body: "queued" });
    const stored = q.get(job.id);
    expect(stored?.ack_comment_id).toBe(88);
    expect(stored?.ack_comment_kind).toBe("issue");
    expect(stored?.ack_body).toBe("queued");
  });
});
