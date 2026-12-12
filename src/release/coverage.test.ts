import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeReleaseCoverage, loadReviewedHeads } from "./coverage.ts";
import { runGit } from "../prepare/mirror.ts";

const git = async (cwd: string, ...args: string[]): Promise<string> => (await runGit(args, { cwd })).stdout.trim();
const commit = async (cwd: string, message: string): Promise<string> => {
  await runGit(["-c", "user.name=Coverage Test", "-c", "user.email=coverage@example.invalid", "commit", "-am", message], { cwd });
  return git(cwd, "rev-parse", "HEAD");
};

test("release coverage keeps later and branch hunks while skipping reviewed lines", async () => {
  const root = await mkdtemp(join(tmpdir(), "release-coverage-git-"));
  try {
    const repo = join(root, "repo");
    await runGit(["init", "--initial-branch=main", repo]);
    const initial = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join("\n") + "\n";
    await writeFile(join(repo, "story.txt"), initial);
    await runGit(["add", "."], { cwd: repo });
    const baseSha = await commit(repo, "base");

    const reviewed = initial.replace("line-1", "reviewed-line-1");
    await writeFile(join(repo, "story.txt"), reviewed);
    const reviewedSha = await commit(repo, "reviewed change");

    await writeFile(join(repo, "story.txt"), reviewed.replace("line-20", "later-line-20"));
    await commit(repo, "later unreviewed change");

    await git(repo, "switch", "-c", "unreviewed-branch", reviewedSha);
    await writeFile(join(repo, "branch.txt"), "branch-only\n");
    await runGit(["add", "branch.txt"], { cwd: repo });
    await commit(repo, "unreviewed branch change");
    await git(repo, "switch", "main");
    await runGit(["merge", "--no-edit", "--no-ff", "unreviewed-branch"], { cwd: repo });
    const headSha = await git(repo, "rev-parse", "HEAD");
    const diff = (await runGit(["diff", "--no-ext-diff", "--find-renames", "-U0", baseSha, headSha, "--"], { cwd: repo })).stdout;
    const mirror = join(root, "mirror.git");
    await runGit(["clone", "--bare", "-q", repo, mirror]);

    const result = await computeReleaseCoverage({
      gitDir: mirror,
      headSha,
      baseSha,
      diff,
      reviewed: [{ sha: reviewedSha, kind: "pull_request", pr: 12 }],
    });

    expect(result.coveredHunks).toBe(1);
    expect(result.uncoveredHunks).toBe(2);
    expect(result.coveredBy).toEqual({ "story.txt": [12] });
    expect(result.summary).toContain("local lanes skipped for 1 hunks already reviewed (PR reviews #12)");
    expect(result.uncoveredDiff).toContain("+later-line-20");
    expect(result.uncoveredDiff).toContain("+branch-only");
    expect(result.uncoveredDiff).not.toContain("+reviewed-line-1");
    const manyReviewed = [
      ...Array.from({ length: 500 }, () => ({ sha: reviewedSha, kind: "pull_request" as const, pr: 12 })),
      ...Array.from({ length: 500 }, (_, i) => ({ sha: (i + 1).toString(16).padStart(40, "0"), kind: "pull_request" as const, pr: 1000 + i })),
    ];
    const manyResult = await computeReleaseCoverage({ gitDir: mirror, headSha, baseSha, diff, reviewed: manyReviewed });
    expect(manyResult.coveredHunks).toBe(result.coveredHunks);
    expect(manyResult.uncoveredHunks).toBe(result.uncoveredHunks);
    expect(manyResult.uncoveredDiff).toBe(result.uncoveredDiff);
    expect(manyResult.coveredBy).toEqual(result.coveredBy);


    const patch = join(root, "uncovered.patch");
    await writeFile(patch, result.uncoveredDiff);
    const applyTree = join(root, "apply");
    await runGit(["clone", "-q", repo, applyTree]);
    await git(applyTree, "checkout", "-q", baseSha);
    await runGit(["apply", "--check", patch], { cwd: applyTree });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadReviewedHeads reads only completed jobs with stored results", async () => {
  const root = await mkdtemp(join(tmpdir(), "release-coverage-db-"));
  const dbPath = join(root, "state.db");
  try {
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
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
        updated_at TEXT NOT NULL
      );
      CREATE TABLE review_results (
        job_id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL,
        review_json TEXT NOT NULL,
        summary_markdown TEXT NOT NULL,
        completed_at TEXT NOT NULL
      );
    `);
    const insertJob = db.query(`INSERT INTO jobs (id, kind, repo, pr, head_sha, base_sha, since_sha, base_ref, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    insertJob.run("pre", "pre_pr", "acme/app", null, "a".repeat(40), "base-pre", null, "master", "completed", "2026-01-01", "2026-01-01");
    insertJob.run("pr", "pull_request", "acme/app", 12, "b".repeat(40), "base-pr", "since-pr", "master", "completed", "2026-01-02", "2026-01-02");
    insertJob.run("failed", "pull_request", "acme/app", 13, "c".repeat(40), "base-failed", null, "master", "failed", "2026-01-03", "2026-01-03");
    insertJob.run("other-repo", "pull_request", "other/app", 14, "d".repeat(40), "base-other", null, "master", "completed", "2026-01-04", "2026-01-04");
    insertJob.run("no-result", "pull_request", "acme/app", 15, "e".repeat(40), "base-no-result", null, "master", "completed", "2026-01-05", "2026-01-05");
    const insertResult = db.query("INSERT INTO review_results (job_id, schema_version, review_json, summary_markdown, completed_at) VALUES (?, ?, ?, ?, ?)");
    insertResult.run("pre", 1, "{}", "", "2026-01-01");
    insertResult.run("pr", 1, "{}", "", "2026-01-02");
    insertResult.run("failed", 1, "{}", "", "2026-01-03");
    insertResult.run("other-repo", 1, "{}", "", "2026-01-04");
    db.close();

    await expect(loadReviewedHeads(dbPath, "acme/app")).resolves.toEqual([
      { sha: "a".repeat(40), kind: "pre_pr", pr: null, base: "base-pre" },
      { sha: "b".repeat(40), kind: "pull_request", pr: 12, base: "since-pr" },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("review bases exclude unreviewed commits already in the reviewed branch base", async () => {
  const root = await mkdtemp(join(tmpdir(), "release-coverage-review-base-"));
  try {
    const repo = join(root, "repo");
    await runGit(["init", "--initial-branch=main", repo]);
    const initial = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join("\n") + "\n";
    await writeFile(join(repo, "story.txt"), initial);
    await runGit(["add", "."], { cwd: repo });
    const releaseBase = await commit(repo, "release base");

    await git(repo, "switch", "-c", "unreviewed");
    await writeFile(join(repo, "story.txt"), initial.replace("line-1", "unreviewed-line-1"));
    await commit(repo, "unreviewed branch");
    await git(repo, "switch", "main");
    await runGit(["merge", "--no-edit", "--no-ff", "unreviewed"], { cwd: repo });
    const reviewBase = await git(repo, "rev-parse", "HEAD");

    await writeFile(join(repo, "story.txt"), initial.replace("line-1", "unreviewed-line-1").replace("line-20", "reviewed-line-20"));
    const reviewHead = await commit(repo, "reviewed follow-up");
    const diff = (await runGit(["diff", "-U0", releaseBase, reviewHead, "--"], { cwd: repo })).stdout;
    const result = await computeReleaseCoverage({
      gitDir: repo,
      headSha: reviewHead,
      baseSha: releaseBase,
      diff,
      reviewed: [{ sha: reviewHead, kind: "pull_request", pr: 44, base: reviewBase }],
    });

    expect(result.coveredHunks).toBe(1);
    expect(result.uncoveredHunks).toBe(1);
    expect(result.coveredBy).toEqual({ "story.txt": [44] });
    expect(result.uncoveredDiff).toContain("+unreviewed-line-1");
    expect(result.uncoveredDiff).not.toContain("+reviewed-line-20");
    expect(result.summary).not.toContain("fell back");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("deletion-only hunks remain uncovered conservatively", async () => {
  const root = await mkdtemp(join(tmpdir(), "release-coverage-delete-"));
  try {
    const repo = join(root, "repo");
    await runGit(["init", "--initial-branch=main", repo]);
    await writeFile(join(repo, "remove.txt"), "keep\nremove\n");
    await runGit(["add", "."], { cwd: repo });
    const baseSha = await commit(repo, "base");
    await writeFile(join(repo, "remove.txt"), "keep\n");
    const headSha = await commit(repo, "delete line");
    const diff = (await runGit(["diff", "-U0", baseSha, headSha, "--"], { cwd: repo })).stdout;

    const result = await computeReleaseCoverage({ gitDir: repo, headSha, baseSha, diff, reviewed: [{ sha: baseSha, kind: "pull_request", pr: 1 }] });
    expect(result.coveredHunks).toBe(0);
    expect(result.uncoveredHunks).toBe(1);
    expect(result.uncoveredDiff).toContain("-remove");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
