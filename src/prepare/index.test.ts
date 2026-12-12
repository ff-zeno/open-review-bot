import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jobId, loadGlobalConfig } from "../lib/config.ts";
import type { PullRequestInfo, RepoConfig } from "../lib/types.ts";
import { ensureCommit, ensureMirror, resolveCommit, runGit } from "./mirror.ts";
import { prepareJob, PrepareFailure } from "./index.ts";

const ID = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false"];

async function commit(origin: string, file: string, body: string): Promise<string> {
  await writeFile(join(origin, file), body);
  await runGit(["add", file], { cwd: origin });
  await runGit([...ID, "commit", "-m", file], { cwd: origin });
  return resolveCommit(origin, "HEAD");
}

/** origin: main has `base`, PR head branches from it; main later moves to `moved`. */
async function fixture(root: string) {
  const origin = join(root, "origin");
  await runGit(["init", "--initial-branch=main", origin]);
  const base = await commit(origin, "base.txt", "base\n");
  await runGit(["checkout", "-b", "feature"], { cwd: origin });
  const head = await commit(origin, "feature.txt", "feature\n");
  await runGit(["update-ref", "refs/pull/7/head", head], { cwd: origin });
  await runGit(["checkout", "main"], { cwd: origin });
  // The base moves after admission and the PR head is merged back into it.
  await runGit([...ID, "merge", "--no-ff", "-m", "merge feature", "feature"], { cwd: origin });
  const moved = await commit(origin, "later.txt", "later\n");
  const repo: RepoConfig = {
    name: "acme/demo", pack: "go", base_branches: ["main"], clone_url: origin,
    max_inline: 15, gitleaks_config: null, deny_paths: [], lanes: {},
  };
  const pr: PullRequestInfo = {
    repo: repo.name, number: 7, title: "t", body: "", author: "ada", draft: false, closed: false,
    base_ref: "main", head_ref: "feature", base_sha: moved, head_sha: head,
    created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z", html_url: "https://github.com/acme/demo/pull/7",
  };
  return { repo, pr, base, head };
}

test("pull-request preparation compares against the base pinned at admission, not the moved branch", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-prepare-pin-"));
  try {
    const { repo, pr, base, head } = await fixture(root);
    const cfg = { ...(await loadGlobalConfig()), work_dir: join(root, "work") };
    const prepared = await prepareJob({ cfg, repo, pr, job_id: jobId(repo.name, pr.number, pr.head_sha), base_sha: base, checks: [] });
    expect(prepared.manifest.base_sha).toBe(base);
    expect(prepared.manifest.head_sha).toBe(head);
    // The moved tip already contains the head, so resolving the branch now would yield an empty diff.
    expect(await Bun.file(join(prepared.runDir, "diff.patch")).text()).toContain("feature.txt");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a pinned base the origin no longer has fails preparation instead of falling back to the branch", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-prepare-pin-"));
  try {
    const { repo, pr } = await fixture(root);
    const cfg = { ...(await loadGlobalConfig()), work_dir: join(root, "work") };
    const err = await prepareJob({ cfg, repo, pr, job_id: jobId(repo.name, pr.number, pr.head_sha), base_sha: "f".repeat(40), checks: [] }).catch(e => e);
    expect(err).toBeInstanceOf(PrepareFailure);
    expect((err as PrepareFailure).reason).toBe("base_unavailable");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// case: MACK-012
test("a re-review of the same head prepares in its own run directory and leaves the earlier run's evidence alone", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-prepare-rerun-"));
  try {
    const { repo, pr, base } = await fixture(root);
    const cfg = { ...(await loadGlobalConfig()), work_dir: join(root, "work") };
    const first = await prepareJob({ cfg, repo, pr, job_id: jobId(repo.name, pr.number, pr.head_sha), base_sha: base, checks: [] });
    await Bun.write(join(first.runDir, "review.json"), "first run evidence\n");
    const firstManifest = await Bun.file(join(first.runDir, "manifest.json")).text();
    const second = await prepareJob({ cfg, repo, pr, job_id: jobId(repo.name, pr.number, pr.head_sha, 2), base_sha: base, checks: [] });
    expect(second.runDir).not.toBe(first.runDir);
    expect(second.manifest.job_id).toBe(jobId(repo.name, pr.number, pr.head_sha, 2));
    expect(await Bun.file(join(first.runDir, "review.json")).text()).toBe("first run evidence\n");
    expect(await Bun.file(join(first.runDir, "manifest.json")).text()).toBe(firstManifest);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// case: PRV-012
test("pre-PR preparation reviews the submitted head and base after both branches are force-moved", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-prepare-prepr-"));
  try {
    const { repo } = await fixture(root);
    const origin = repo.clone_url;
    await runGit(["checkout", "-b", "topic", "main"], { cwd: origin });
    const b1 = await resolveCommit(origin, "main");
    const h1 = await commit(origin, "topic.txt", "topic one\n");
    const cfg = { ...(await loadGlobalConfig()), work_dir: join(root, "work") };
    // Admission fetches the pinned commits into the mirror (as the HTTP submission does).
    const gitDir = await ensureMirror(cfg, repo);
    expect(await ensureCommit(gitDir, h1)).toBe(true);
    // Both refs move before the worker prepares: topic is rewritten, main advances.
    await runGit(["reset", "--hard", "main"], { cwd: origin });
    const h2 = await commit(origin, "topic.txt", "topic two\n");
    await runGit(["checkout", "main"], { cwd: origin });
    const b2 = await commit(origin, "main-later.txt", "later\n");
    const prepared = await prepareJob({ cfg, repo, checks: [], prePr: { id: "acme-demo-pre-test", repo: repo.name, head_sha: h1, base_sha: b1, base_ref: "main", title: null } });
    expect(prepared.manifest.head_sha).toBe(h1);
    expect(prepared.manifest.base_sha).toBe(b1);
    const diff = await Bun.file(join(prepared.runDir, "diff.patch")).text();
    expect(diff).toContain("+topic one");
    expect(diff).not.toContain("topic two");
    expect(diff).not.toContain("main-later.txt");
    expect([h2, b2]).not.toContain(prepared.manifest.head_sha);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// case: PRV-016
test("pre-PR preparation of unrelated histories fails with the bounded merge_base_missing reason", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-prepare-prepr-"));
  try {
    const { repo, base } = await fixture(root);
    const origin = repo.clone_url;
    await runGit(["checkout", "--orphan", "unrelated"], { cwd: origin });
    await runGit(["rm", "-rf", "--cached", "."], { cwd: origin });
    const orphan = await commit(origin, "other.txt", "other\n");
    await runGit(["checkout", "-f", "main"], { cwd: origin });
    const cfg = { ...(await loadGlobalConfig()), work_dir: join(root, "work") };
    const err = await prepareJob({ cfg, repo, checks: [], prePr: { id: "acme-demo-pre-unrelated", repo: repo.name, head_sha: orphan, base_sha: base, base_ref: "main", title: null } }).catch(e => e);
    expect(err).toBeInstanceOf(PrepareFailure);
    expect((err as PrepareFailure).reason).toBe("merge_base_missing");
    expect((err as PrepareFailure).reason).not.toContain(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(!Bun.which("gitleaks"))("prepareJob redacts secrets in diff.patch for v2 stages", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-prepare-gitleaks-"));
  try {
    const { repo, pr, base } = await fixture(root);
    const origin = repo.clone_url;
    const awsKey = "AKIA" + "THM5K2PQRSTUVWXY";
    await runGit(["checkout", "feature"], { cwd: origin });
    const head = await commit(origin, "secret.ts", `export const key = "${awsKey}";\n`);
    await runGit(["update-ref", "refs/pull/7/head", head], { cwd: origin });
    const cfg = { ...(await loadGlobalConfig()), work_dir: join(root, "work") };
    const prepared = await prepareJob({
      cfg,
      repo,
      pr: { ...pr, head_sha: head },
      job_id: jobId(repo.name, pr.number, head),
      base_sha: base,
      checks: [],
    });
    const diff = await Bun.file(join(prepared.runDir, "diff.patch")).text();
    expect(diff).not.toContain(awsKey);
    expect(diff).toContain("[REDACTED:aws-access-token]");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a lane that runs yields a manifest that passes schema validation, so the review can proceed", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-prepare-lanes-"));
  try {
    const { repo, pr, base } = await fixture(root);
    const withLane: RepoConfig = { ...repo, lanes: { correctness: { triggers: ["**"] } } };
    const cfg = { ...(await loadGlobalConfig()), work_dir: join(root, "work") };
    const prepared = await prepareJob({ cfg, repo: withLane, pr, job_id: jobId(repo.name, pr.number, pr.head_sha), base_sha: base, checks: [] });
    const lane = prepared.manifest.lanes.find(l => l.id === "correctness");
    expect(lane?.status).toBe("run");
    expect(lane?.task_agent).toMatch(/^lane-trusted--[a-z0-9-]+--[a-z0-9-]+--[a-z0-9-]+$/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
