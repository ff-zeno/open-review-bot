import { describe, expect, test } from "bun:test";
import type { Review } from "../lib/types.ts";
import { setFluxStatus, setReviewStatus } from "./status.ts";

const repo = { base_branches: ["develop"], review_status: true };
const review = (over: Partial<Review> = {}): Review => ({
  schema_version: 1,
  job_id: "job",
  head_sha: "a".repeat(40),
  walkthrough: [],
  lanes: [],
  findings: [],
  dropped: [],
  ...over,
});

describe("flux commit status", () => {
  test("posts pending then success and failure based on review findings", async () => {
    const calls: Array<{ state: string; description: string }> = [];
    const gh = { createCommitStatus: async (_repo: string, _sha: string, state: "pending" | "success" | "failure" | "error", description: string) => { calls.push({ state, description }); } };
    await setFluxStatus(gh, repo, "acme/app", "develop", "a".repeat(40), "pending", "open-review-bot review in progress");
    await setReviewStatus(gh, repo, "acme/app", "develop", "a".repeat(40), review());
    await setReviewStatus(gh, repo, "acme/app", "develop", "b".repeat(40), review({ open_minor_findings: [{ fingerprint: "f", path: "x.ts", line: 1, title: "minor", first_raised_pr: 1 }] }));
    expect(calls).toEqual([
      { state: "pending", description: "open-review-bot review in progress" },
      { state: "success", description: "open-review-bot review passed" },
      { state: "failure", description: "open-review-bot: 1 open minor finding" },
    ]);
  });

  test("a missing statuses permission fails soft and logs once", async () => {
    const logs: string[] = [];
    const forbidden = Object.assign(new Error("forbidden"), { status: 403 });
    const gh = { createCommitStatus: async () => { throw forbidden; } };
    await setFluxStatus(gh, repo, "acme/app", "develop", "a".repeat(40), "pending", "in progress", message => logs.push(message));
    await setFluxStatus(gh, repo, "acme/app", "develop", "b".repeat(40), "success", "passed", message => logs.push(message));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("statuses:write");
  });

  test("status can be disabled per repository", async () => {
    const calls: string[] = [];
    const gh = { createCommitStatus: async () => { calls.push("called"); } };
    await setFluxStatus(gh, { base_branches: ["develop"], review_status: false }, "acme/app", "develop", "a".repeat(40), "pending", "in progress");
    await setFluxStatus(gh, { base_branches: ["develop"], flux_review_status: false }, "acme/app", "develop", "a".repeat(40), "pending", "in progress");
    await setFluxStatus(gh, { base_branches: ["develop"], review_status: true, flux_review_status: false }, "acme/app", "develop", "a".repeat(40), "success", "open-review-bot review passed");
    expect(calls).toEqual(["called"]);
  });
});
