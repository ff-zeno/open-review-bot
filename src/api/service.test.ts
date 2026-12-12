import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RepoConfig, Review } from "../lib/types.ts";
import { collectRunCost } from "../metrics/run-cost.ts";
import { resolveCommit, runGit } from "../prepare/mirror.ts";
import { QueueStore } from "../queue/store.ts";
import { createReviewService, type ReviewService } from "./service.ts";
import type { SubmitOutcome } from "./types.ts";

const ID = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false"];

async function commit(origin: string, file: string): Promise<string> {
  await writeFile(join(origin, file), `${file}\n`);
  await runGit(["add", file], { cwd: origin });
  await runGit([...ID, "commit", "-m", file], { cwd: origin });
  return resolveCommit(origin, "HEAD");
}

type Ctx = {
  root: string;
  queue: QueueStore;
  service: ReviewService;
  submit: (head_sha: string) => Promise<SubmitOutcome>;
  first: string;
  second: string;
};

/** A local origin with `main` and two feature commits, plus the review service. */
async function setup(root: string): Promise<Ctx> {
  const origin = join(root, "origin");
  await runGit(["init", "--initial-branch=main", origin]);
  const base = await commit(origin, "base.txt");
  await runGit(["checkout", "-b", "feature"], { cwd: origin });
  const first = await commit(origin, "one.txt");
  const second = await commit(origin, "two.txt");
  await runGit(["checkout", "main"], { cwd: origin });
  const repo: RepoConfig = {
    name: "acme/demo", pack: "go", base_branches: ["main"], clone_url: origin,
    max_inline: 15, gitleaks_config: null, deny_paths: [], lanes: {},
  };
  const queue = new QueueStore(":memory:", 2);
  const service = createReviewService({ cfg: { work_dir: join(root, "work"), http: undefined }, repos: new Map([[repo.name, repo]]), queue });
  const submit = (head_sha: string) => service.submit({ repository: repo.name, head_sha, base_sha: base, base_ref: "main", title: null });
  return { root, queue, service, submit, first, second };
}

async function completeWithSpend(ctx: Ctx, jobId: string, usd: number): Promise<void> {
  const { queue } = ctx;
  const job = queue.get(jobId)!;
  queue.transition(job.id, "preparing");
  queue.transition(job.id, "reviewing");
  const run = join(ctx.root, "run", job.id);
  await mkdir(run, { recursive: true });
  const end = { type: "message_end", message: { role: "assistant", provider: "anthropic-credits", usage: { input: 10, output: 5, cost: { total: usd } } } };
  await writeFile(join(run, "orchestrator.jsonl"), `${JSON.stringify(end)}\n`);
  queue.recordRunUsage(job.id, 1, await collectRunCost(run));
  const review: Review = { schema_version: 1, job_id: job.id, head_sha: job.head_sha, walkthrough: ["w"], lanes: [], findings: [], dropped: [] };
  queue.complete(job.id, { schema_version: 1, review, summary_markdown: "## Review\n", completed_at: new Date().toISOString() });
}

// case: ACR-006
// case: PRV-039
// case: PRV-046
test("recorded v2 spend never blocks new submissions and completed work stays readable", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-service-budget-"));
  try {
    const ctx = await setup(root);
    const admitted = await ctx.submit(ctx.first);
    if (admitted.kind !== "accepted") throw new Error(`expected admission, got ${admitted.kind}`);
    const jobId = admitted.status.job_id;
    await completeWithSpend(ctx, jobId, 250);
    expect(ctx.queue.monthSpendUsd(new Date())).toBeCloseTo(250, 10);

    const next = await ctx.submit(ctx.second);
    expect(next.kind).toBe("accepted");
    if (next.kind === "accepted") expect(next.created).toBe(true);

    const status = ctx.service.status(jobId);
    expect(status?.state).toBe("completed");
    expect(status?.result?.review.job_id).toBe(jobId);
    const again = await ctx.submit(ctx.first);
    expect(again.kind).toBe("accepted");
    if (again.kind === "accepted") {
      expect(again.created).toBe(false);
      expect(again.status.job_id).toBe(jobId);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
