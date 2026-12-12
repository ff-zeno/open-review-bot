import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { CommitComparison, IssueComment } from "../github/client.ts";
import type { RepoConfig } from "../lib/types.ts";
import { runGit } from "../prepare/mirror.ts";
import { checkStaleReview, changedCodeLines, STALE_REVIEW_MARKER } from "./index.ts";

const repoConfig: RepoConfig = {
  name: "acme/app",
  pack: "go",
  base_branches: ["develop"],
  clone_url: "https://github.com/acme/app.git",
  max_inline: 10,
  gitleaks_config: null,
  deny_paths: [],
  lanes: {},
  flux_review_status: true,
};

function ghFixture(comparison: CommitComparison) {
  const comments: IssueComment[] = [];
  const statuses: string[] = [];
  let created = 0;
  let updated = 0;
  return {
    comments,
    statuses,
    get created() { return created; },
    get updated() { return updated; },
    isAncestor: async (_repo: string, _ancestor: string, _descendant: string) => true,
    compareCommits: async () => comparison,
    listIssueComments: async () => comments,
    createIssueComment: async (_repo: string, _pr: number, body: string) => {
      created++;
      comments.push({ id: created, body });
      return { id: created };
    },
    updateIssueComment: async (_repo: string, id: number, body: string) => {
      updated++;
      const comment = comments.find(row => row.id === id);
      if (comment) comment.body = body;
    },
    createCommitStatus: async (_repo: string, _sha: string, state: "pending" | "success" | "failure" | "error", description?: string) => {
      statuses.push(description ? `${state}:${description}` : state);
    },
  };
}

const file = (filename: string, additions: number, deletions = 0) => ({ filename, additions, deletions });

describe("stale review check", () => {
  test("flags over-threshold commits/lines, excludes docs/generated/locks, and updates one marker", async () => {
    const gh = ghFixture({
      status: "ahead",
      ahead_by: 4,
      total_commits: 4,
      files: [file("src/app.go", 80), file("src/other.go", 30), file("docs/notes.md", 500), file("api.pb.go", 500), file("go.sum", 500)],
    });
    const first = await checkStaleReview({ gh, repo: "acme/app", repoConfig, pr: 7, baseRef: "develop", headSha: "b".repeat(40), reviewedHeads: ["a".repeat(40)], maxCommits: 3, maxLines: 100 });
    const second = await checkStaleReview({ gh, repo: "acme/app", repoConfig, pr: 7, baseRef: "develop", headSha: "b".repeat(40), reviewedHeads: ["a".repeat(40)], maxCommits: 3, maxLines: 100 });
    expect(first).toMatchObject({ baseline_sha: "a".repeat(40), commits: 4, lines: 110, stale: true });
    expect(second.stale).toBe(true);
    expect(gh.created).toBe(1);
    expect(gh.updated).toBe(1);
    expect(gh.comments).toHaveLength(1);
    expect(gh.comments[0]?.body).toContain(STALE_REVIEW_MARKER);
    expect(gh.comments[0]?.body).toContain("open-review-bot is stale:");
    expect(gh.comments[0]?.body).toContain("@open-review-bot full review");
    expect(gh.statuses[0]).toMatch(/^pending:open-review-bot review stale: 4 commits, 110 code lines since /);
    expect(gh.statuses).toHaveLength(2);
  });

  test("uses custom mentionHandle in stale comment when provided", async () => {
    const gh = ghFixture({ status: "ahead", ahead_by: 4, total_commits: 4, files: [file("src/app.go", 10)] });
    const res = await checkStaleReview({
      gh,
      repo: "acme/app",
      repoConfig,
      pr: 8,
      baseRef: "develop",
      headSha: "b".repeat(40),
      reviewedHeads: ["a".repeat(40)],
      maxCommits: 3,
      maxLines: 100,
      mentionHandle: "@acme-bot",
    });
    expect(res.stale).toBe(true);
    expect(gh.comments[0]?.body).toContain("open-review-bot is stale:");
    expect(gh.comments[0]?.body).toContain("@acme-bot full review");
    expect(gh.comments[0]?.body).not.toContain("@open-review-bot");
  });

  test("keeps success at or under both thresholds", async () => {
    const gh = ghFixture({ status: "ahead", ahead_by: 3, total_commits: 3, files: [file("src/app.go", 100)] });
    const result = await checkStaleReview({ gh, repo: "acme/app", repoConfig, pr: 7, baseRef: "develop", headSha: "b".repeat(40), reviewedHeads: ["a".repeat(40)], maxCommits: 3, maxLines: 100 });
    expect(result.stale).toBe(false);
    expect(gh.created).toBe(0);
    expect(gh.statuses).toEqual(["success:open-review-bot review passed"]);
  });

  test("counts only code changes from generated-glob packs", () => {
    expect(changedCodeLines([file("docs/a.md", 10), file("pkg/client.pb.go", 20), file("src/main.go", 7), file("go.sum", 100)], "go")).toBe(7);
  });

  test("updates legacy flux-review stale comment instead of double-posting", async () => {
    const gh = ghFixture({ status: "ahead", ahead_by: 4, total_commits: 4, files: [file("src/app.go", 10)] });
    gh.comments.push({ id: 99, body: "<!-- flux-review:stale:v1 -->\nold body" });
    await checkStaleReview({ gh, repo: "acme/app", repoConfig, pr: 7, baseRef: "develop", headSha: "b".repeat(40), reviewedHeads: ["a".repeat(40)], maxCommits: 3, maxLines: 100 });
    expect(gh.created).toBe(0);
    expect(gh.updated).toBe(1);
    expect(gh.comments).toHaveLength(1);
    expect(gh.comments[0]?.body).toContain("<!-- open-review-bot:stale:v1 -->");
  });

  test("never overwrites a failing baseline review status with success", async () => {
    const freshGh = ghFixture({ status: "identical", ahead_by: 0, total_commits: 0, files: [] });
    const freshRes = await checkStaleReview({
      gh: freshGh,
      repo: "acme/app",
      repoConfig,
      pr: 7,
      baseRef: "develop",
      headSha: "a".repeat(40),
      reviewedHeads: ["a".repeat(40)],
      maxCommits: 3,
      maxLines: 100,
      baselinePassed: () => false,
    });
    expect(freshRes).toMatchObject({ baseline_sha: "a".repeat(40), commits: 0, lines: 0, stale: false, checked: true });
    expect(freshGh.statuses).toEqual([]);

    const failingBaselineGh = ghFixture({ status: "ahead", ahead_by: 1, total_commits: 1, files: [file("src/app.go", 5)] });
    const failingRes = await checkStaleReview({
      gh: failingBaselineGh,
      repo: "acme/app",
      repoConfig,
      pr: 7,
      baseRef: "develop",
      headSha: "b".repeat(40),
      reviewedHeads: ["a".repeat(40)],
      maxCommits: 3,
      maxLines: 100,
      baselinePassed: () => false,
    });
    expect(failingRes).toMatchObject({ baseline_sha: "a".repeat(40), commits: 1, lines: 5, stale: false, checked: true });
    expect(failingBaselineGh.statuses).toEqual([]);
  });
});

async function commit(work: string, name: string): Promise<string> {
  await writeFile(join(work, `${name}.go`), `package ${name}\n`);
  await runGit(["add", "."], { cwd: work });
  await runGit(["commit", "-m", name], { cwd: work });
  return (await runGit(["rev-parse", "HEAD"], { cwd: work })).stdout.trim();
}

test("local stale history ignores a pre-PR head already in base and picks the closest valid head", async () => {
  const root = await mkdtemp(join(tmpdir(), "flux-stale-local-"));
  try {
    const work = join(root, "work");
    const mirror = join(root, "mirror.git");
    await mkdir(work);
    await runGit(["init", "-q"], { cwd: work });
    await runGit(["config", "user.email", "test@example.com"], { cwd: work });
    await runGit(["config", "user.name", "Test"], { cwd: work });
    await commit(work, "root");
    await commit(work, "base");
    const prePrInBase = await commit(work, "merged-prepr");
    const baseSha = await commit(work, "develop");
    const firstPrHead = await commit(work, "pr-one");
    const secondPrHead = await commit(work, "pr-two");
    await commit(work, "pr-three");
    const headSha = await commit(work, "pr-four");
    await runGit(["clone", "--bare", work, mirror], { cwd: root });

    const gh = {
      listIssueComments: async () => [],
      createIssueComment: async () => ({ id: 1 }),
      updateIssueComment: async () => {},
      createCommitStatus: async () => {},
    };
    const result = await checkStaleReview({
      gh,
      repo: "acme/app",
      repoConfig,
      pr: 7,
      baseRef: "develop",
      baseSha,
      headSha,
      reviewedHeads: [prePrInBase, firstPrHead, secondPrHead],
      maxCommits: 3,
      maxLines: 100,
      local: { gitDir: mirror, baseSha },
    });
    expect(result).toMatchObject({ baseline_sha: secondPrHead, commits: 2, checked: true, stale: false });

    const unrelated = await checkStaleReview({
      gh,
      repo: "acme/app",
      repoConfig,
      pr: 7,
      baseRef: "develop",
      baseSha,
      headSha,
      reviewedHeads: [prePrInBase],
      maxCommits: 3,
      maxLines: 100,
      local: { gitDir: mirror, baseSha },
    });
    expect(unrelated).toMatchObject({ baseline_sha: null, checked: true, stale: false });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local numstat -z parser counts single-file changes and renames accurately", async () => {
  const root = await mkdtemp(join(tmpdir(), "orb-stale-numstat-"));
  try {
    const work = join(root, "work");
    const mirror = join(root, "mirror.git");
    await mkdir(work);
    await runGit(["init", "-q"], { cwd: work });
    await runGit(["config", "user.email", "test@example.com"], { cwd: work });
    await runGit(["config", "user.name", "Test"], { cwd: work });
    await writeFile(join(work, "old.go"), "package main\nfunc a() {}\nfunc b() {}\n");
    await runGit(["add", "."], { cwd: work });
    await runGit(["commit", "-m", "base"], { cwd: work });
    const baseSha = (await runGit(["rev-parse", "HEAD"], { cwd: work })).stdout.trim();

    await writeFile(join(work, "single.go"), "package main\nfunc c() {}\n");
    await runGit(["add", "."], { cwd: work });
    await runGit(["commit", "-m", "single"], { cwd: work });
    const singleHead = (await runGit(["rev-parse", "HEAD"], { cwd: work })).stdout.trim();

    await runGit(["mv", "old.go", "renamed.go"], { cwd: work });
    await writeFile(join(work, "renamed.go"), "package main\nfunc a() {}\nfunc b() {}\nfunc d() {}\n");
    await runGit(["add", "."], { cwd: work });
    await runGit(["commit", "-m", "rename"], { cwd: work });
    const renameHead = (await runGit(["rev-parse", "HEAD"], { cwd: work })).stdout.trim();

    await runGit(["clone", "--bare", work, mirror], { cwd: root });
    const statuses: string[] = [];
    const gh = {
      listIssueComments: async () => [],
      createIssueComment: async () => ({ id: 1 }),
      updateIssueComment: async () => {},
      createCommitStatus: async (_r: string, _s: string, state: string) => { statuses.push(state); },
    };

    const singleRes = await checkStaleReview({
      gh,
      repo: "acme/app",
      repoConfig,
      pr: 7,
      baseRef: "develop",
      baseSha,
      headSha: singleHead,
      reviewedHeads: [baseSha],
      maxCommits: 10,
      maxLines: 10,
      local: { gitDir: mirror, baseSha },
    });
    // baseSha is in mergeBase so use a branch commit after baseSha as baseline
    expect(singleRes.checked).toBe(true);

    const renameRes = await checkStaleReview({
      gh,
      repo: "acme/app",
      repoConfig,
      pr: 7,
      baseRef: "develop",
      baseSha,
      headSha: renameHead,
      reviewedHeads: [singleHead],
      maxCommits: 10,
      maxLines: 10,
      local: { gitDir: mirror, baseSha },
    });
    expect(renameRes).toMatchObject({ baseline_sha: singleHead, commits: 1, lines: 1, checked: true, stale: false });

    // Also verify single-file change between two PR commits (neither in base)
    await writeFile(join(work, "extra.go"), "package main\nfunc e() {}\nfunc f() {}\n");
    await runGit(["add", "."], { cwd: work });
    await runGit(["commit", "-m", "extra"], { cwd: work });
    const extraHead = (await runGit(["rev-parse", "HEAD"], { cwd: work })).stdout.trim();
    await runGit(["fetch", work, `${extraHead}:refs/heads/extra`], { cwd: mirror });

    const singleFileRes = await checkStaleReview({
      gh,
      repo: "acme/app",
      repoConfig,
      pr: 7,
      baseRef: "develop",
      baseSha,
      headSha: extraHead,
      reviewedHeads: [renameHead],
      maxCommits: 10,
      maxLines: 2,
      local: { gitDir: mirror, baseSha },
    });
    expect(singleFileRes).toMatchObject({ baseline_sha: renameHead, commits: 1, lines: 3, checked: true, stale: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
