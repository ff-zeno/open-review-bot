import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RepoConfig } from "../lib/types.ts";
import { addDetachedWorktree, ensureMirror, removeDetachedWorktree, resolveCommit, runGit } from "./mirror.ts";

test("four jobs share first-time mirror creation and retain independent worktrees", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-mirror-race-"));
  try {
    const origin = join(root, "origin");
    await runGit(["init", "--initial-branch=main", origin]);
    await writeFile(join(origin, "content.txt"), "reviewed content\n");
    await runGit(["add", "content.txt"], { cwd: origin });
    await runGit(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "fixture"], { cwd: origin });
    const repo: RepoConfig = {
      name: "acme/demo", pack: "go", base_branches: ["main"], clone_url: origin,
      max_inline: 15, gitleaks_config: null, deny_paths: [], lanes: {},
    };
    const cfg = { work_dir: join(root, "work") };
    const mirrors = await Promise.all(Array.from({ length: 4 }, () => ensureMirror(cfg, repo)));
    const mirror = mirrors[0]!;
    expect(mirrors).toEqual([mirror, mirror, mirror, mirror]);
    const sha = await resolveCommit(mirror, "main");
    const trees = Array.from({ length: 4 }, (_, i) => join(root, `job-${i}`, "tree"));
    await Promise.all(trees.map(tree => addDetachedWorktree(mirror, tree, sha)));
    // Teardown/pruning for one job must not invalidate another job's checkout.
    await Promise.all([
      removeDetachedWorktree(mirror, trees[0]!),
      addDetachedWorktree(mirror, join(root, "replacement", "tree"), sha),
    ]);
    for (const tree of trees.slice(1)) {
      expect(await readFile(join(tree, "content.txt"), "utf8")).toBe("reviewed content\n");
      expect(await resolveCommit(tree, "HEAD")).toBe(sha);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed mirror mutation releases queued jobs", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-mirror-failure-"));
  try {
    const origin = join(root, "origin");
    await runGit(["init", "--bare", origin]);
    const repo: RepoConfig = {
      name: "acme/demo", pack: "go", base_branches: ["main"], clone_url: origin,
      max_inline: 15, gitleaks_config: null, deny_paths: [], lanes: {},
    };
    const cfg = { work_dir: join(root, "work") };
    const failed = ensureMirror(cfg, { ...repo, clone_url: join(root, "missing") });
    const succeeding = ensureMirror(cfg, repo);
    const results = await Promise.allSettled([failed, succeeding]);
    expect(results[0]!.status).toBe("rejected");
    expect(results[1]!.status).toBe("fulfilled");
    if (results[1]!.status === "fulfilled") {
      const result = await runGit(["rev-parse", "--is-bare-repository"], { cwd: results[1]!.value });
      expect(result.stdout.trim()).toBe("true");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
