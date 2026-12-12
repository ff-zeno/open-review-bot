import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { PullRequestInfo, RepoConfig } from "../lib/types.ts";
import { pollOnce, type PollerQueue } from "./poller.ts";

const repoConfig: RepoConfig = {
  name: "acme/app",
  pack: "go",
  base_branches: ["develop"],
  clone_url: "https://github.com/acme/app.git",
  max_inline: 10,
  gitleaks_config: null,
  deny_paths: [],
  lanes: {},
};
const pr: PullRequestInfo = {
  repo: "acme/app",
  number: 7,
  title: "Change",
  body: "",
  author: "dev",
  draft: false,
  closed: false,
  base_ref: "develop",
  head_ref: "feature",
  base_sha: "c".repeat(40),
  head_sha: "b".repeat(40),
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
  html_url: "https://github.com/acme/app/pull/7",
};

function harness(overrides: { mode: "live" | "shadow"; pr?: PullRequestInfo; repo?: RepoConfig }) {
  const state = { enqueued: 0, isAncestorCalls: 0, compareCalls: 0, comments: [] as Array<{ id: number; body: string }>, statuses: [] as string[] };
  const queue: PollerQueue = {
    enqueue: () => { state.enqueued++; return { inserted: true, job: {} as never, superseded: 0 }; },
    enqueueRerun: () => { throw new Error("not expected"); },
    findReusableReview: () => undefined,
    hasPrJob: () => false,
    lastReviewedSha: () => "a".repeat(40),
    jobBySha: () => null,
    markCommentSeen: () => false,
    commentsSince: () => null,
    setCommentsSince: () => {},
    clearQueuedSinceSha: () => { throw new Error("not expected"); },
    requeue: () => { throw new Error("not expected"); },
  };
  const gh = {
    listOpenPulls: async () => [overrides.pr ?? pr],
    isAncestor: async () => { state.isAncestorCalls++; return true; },
    compareCommits: async () => { state.compareCalls++; return { status: "ahead", ahead_by: 4, total_commits: 4, files: [{ filename: "src/app.go", additions: 101, deletions: 0 }] }; },
    listIssueComments: async () => state.comments,
    createIssueComment: async (_repo: string, _pr: number, body: string) => { state.comments.push({ id: 1, body }); return { id: 1 }; },
    updateIssueComment: async () => {},
    createCommitStatus: async (_repo: string, _sha: string, status: "pending" | "success" | "failure" | "error") => { state.statuses.push(status); },
  };
  const repo = overrides.repo ?? repoConfig;
  const deps = { cfg: { poll_interval_s: 60, mode: overrides.mode, stale_review: { max_commits: 3, max_lines: 100 } }, repos: new Map([[repo.name, repo]]), gh, queue, now: () => new Date("2026-01-03T00:00:00Z") };
  return { state, deps };
}

test("poll cycle marks stale PR without enqueuing a review and skips unchanged heads", async () => {
  const { state, deps } = harness({ mode: "live" });
  await pollOnce(deps);
  await pollOnce(deps);
  expect(state.enqueued).toBe(0);
  expect(state.comments).toHaveLength(1);
  expect(state.statuses).toEqual(["pending"]);
  expect(state.isAncestorCalls).toBe(1);
  expect(state.compareCalls).toBe(1);
});

test("shadow mode never posts stale-review comments or statuses", async () => {
  const { state, deps } = harness({ mode: "shadow" });
  await pollOnce(deps);
  expect(state.comments).toEqual([]);
  expect(state.statuses).toEqual([]);
});

test("stale checks follow the repository's configured base branches, not a fixed branch name", async () => {
  const trunk: RepoConfig = { ...repoConfig, base_branches: ["trunk"] };
  const onDevelop = harness({ mode: "live", repo: trunk });
  await pollOnce(onDevelop.deps);
  expect(onDevelop.state.comments).toEqual([]);
  const onTrunk = harness({ mode: "live", repo: trunk, pr: { ...pr, base_ref: "trunk" } });
  await pollOnce(onTrunk.deps);
  expect(onTrunk.state.comments).toHaveLength(1);
});

test("falls back to GitHub compare API when local mirror lacks the PR head SHA", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "orb-poller-stale-"));
  try {
    const { state, deps } = harness({ mode: "live" });
    const withWorkDir = { ...deps, cfg: { ...deps.cfg, work_dir: workDir } };
    await pollOnce(withWorkDir);
    await pollOnce(withWorkDir);
    expect(state.comments).toHaveLength(1);
    expect(state.statuses).toEqual(["pending"]);
    expect(state.isAncestorCalls).toBe(1);
    expect(state.compareCalls).toBe(1);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("does not overwrite blocking baseline review status with success on restart or tiny commit", async () => {
  const { state, deps } = harness({ mode: "live" });
  const failingReview = {
    schema_version: 1 as const,
    job_id: "job-1",
    head_sha: "a".repeat(40),
    walkthrough: [],
    lanes: [],
    findings: [{
      title: "Null deref",
      priority: "P0" as const,
      category: "correctness" as const,
      effort: "quick" as const,
      file: "src/app.go",
      line: 10,
      body: "p",
      evidence: "x",
      fix: "f",
      agent_prompt: "a",
      lanes: ["correctness"],
    }],
    dropped: [],
  };
  const queue = {
    ...deps.queue,
    jobBySha: () => ({ id: "job-1" } as never),
    resultFor: () => ({ schema_version: 1 as const, review: failingReview, summary_markdown: "", completed_at: "2026-01-01T00:00:00Z" }),
  };
  const gh = {
    ...deps.gh,
    compareCommits: async () => ({ status: "ahead", ahead_by: 1, total_commits: 1, files: [{ filename: "src/app.go", additions: 2, deletions: 0 }] }),
  };
  await pollOnce({ ...deps, queue, gh });
  expect(state.statuses).toEqual([]);
});
