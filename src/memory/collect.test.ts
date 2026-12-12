import { describe, expect, test } from "bun:test";
import type { Review, ReviewFinding } from "../lib/types.ts";
import { fingerprint } from "../post/fingerprint.ts";
import { QueueStore, type StoredResult } from "../queue/store.ts";
import { collectPriorFindings } from "./collect.ts";
import { recordWontfix } from "./wontfix.ts";

const repo = "acme/example-service";

function finding(over: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    priority: "P3",
    category: "hygiene",
    file: "src/a.ts",
    line: 4,
    title: "unused import",
    body: "drop it",
    fix: "remove",
    evidence: "import x",
    agent_prompt: "remove unused import",
    lanes: ["hygiene"],
    ...over,
  };
}

function completeReview(q: QueueStore, pr: number, head: string, reviewOver: Partial<Review>): { jobId: string; review: Review } {
  const { job } = q.enqueue({ repo, pr, head_sha: head, base_ref: "develop" });
  q.transition(job.id, "preparing");
  q.transition(job.id, "reviewing");
  const review: Review = {
    schema_version: 1,
    job_id: job.id,
    head_sha: job.head_sha,
    walkthrough: ["w"],
    lanes: [],
    findings: [],
    dropped: [],
    ...reviewOver,
  };
  const stored: StoredResult = { schema_version: 1, review, summary_markdown: "##\n", completed_at: "2026-03-15T12:30:00.000Z" };
  q.complete(job.id, stored);
  return { jobId: job.id, review };
}

describe("collectPriorFindings", () => {
  test("collects posted and verifier-refuted findings from completed reviews of listed PRs", () => {
    const q = new QueueStore(":memory:", 2);
    const posted = finding();
    completeReview(q, 10, "a".repeat(40), {
      findings: [posted],
      dropped: [{ lane: "correctness", file: "src/b.ts", line: 8, title: "nil deref", reason: "verifier refuted: not reachable" }],
    });
    const priors = collectPriorFindings(q.db, { repo, prs: [10] });
    const byTitle = Object.fromEntries(priors.map(p => [p.title, p]));
    expect(byTitle["unused import"]?.outcome).toBe("posted");
    expect(byTitle["unused import"]?.first_raised_pr).toBe(10);
    expect(byTitle["nil deref"]?.outcome).toBe("refuted");
    expect(collectPriorFindings(q.db, { repo, prs: [99] })).toEqual([]);
    q.close();
  });

  test("accepts extra source PR numbers and heads for a release review", () => {
    const q = new QueueStore(":memory:", 2);
    completeReview(q, 11, "b".repeat(40), { findings: [finding({ title: "from source pr" })] });
    const priors = collectPriorFindings(q.db, { repo, prs: [11, 12], heads: ["b".repeat(40)] });
    expect(priors.some(p => p.title === "from source pr")).toBe(true);
    q.close();
  });

  test("wontfix overlay wins over a posted finding with the same fingerprint", () => {
    const q = new QueueStore(":memory:", 2);
    const f = finding();
    completeReview(q, 10, "c".repeat(40), { findings: [f] });
    const fp = fingerprint(f.file, f.line, f.title);
    const rec = recordWontfix(q.db, { repo, pr: 10, fingerprint: fp, reason: "intentional for now" });
    expect(rec.ok).toBe(true);
    const priors = collectPriorFindings(q.db, { repo, prs: [10] });
    expect(priors).toHaveLength(1);
    expect(priors[0]?.outcome).toBe("wontfix");
    expect(priors[0]?.reason).toBe("intentional for now");
    q.close();
  });

  test("wontfix rejects an unknown fingerprint", () => {
    const q = new QueueStore(":memory:", 2);
    completeReview(q, 10, "d".repeat(40), { findings: [finding()] });
    const rec = recordWontfix(q.db, { repo, pr: 10, fingerprint: "deadbeef0001", reason: "nope" });
    expect(rec).toEqual({ ok: false, error: "no finding deadbeef0001 for acme/example-service#10" });
    q.close();
  });
});
