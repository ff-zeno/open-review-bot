import { mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { mirrorDir } from "../lib/config.ts";
import type { GlobalConfig, PullRequestInfo, RepoConfig } from "../lib/types.ts";

export interface GitAuth {
  token: string;
}

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

function gitEnv(auth?: GitAuth): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  // Review trees need LFS pointers only; smudging would download large blobs on every job.
  env.GIT_LFS_SKIP_SMUDGE = "1";
  if (auth?.token) {
    delete env.GIT_TRACE;
    delete env.GIT_TRACE_SETUP;
    delete env.GIT_CURL_VERBOSE;
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.extraheader";
    // GitHub git-over-HTTPS takes installation tokens as basic auth with user x-access-token.
    const basic = Buffer.from(`x-access-token:${auth.token}`).toString("base64");
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`;
  }
  return env;
}

function redact(text: string, auth?: GitAuth): string {
  if (!auth?.token) return text;
  const basic = Buffer.from(`x-access-token:${auth.token}`).toString("base64");
  return text.replaceAll(auth.token, "***").replaceAll(basic, "***");
}

/** Run git. Token is injected via GIT_CONFIG extraheader (not argv). */
export async function runGit(
  args: string[],
  opts: { cwd?: string; auth?: GitAuth; allowFail?: boolean } = {},
): Promise<GitResult> {
  const proc = Bun.spawn(["git", ...args], {
    cwd: opts.cwd,
    env: gitEnv(opts.auth),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const result: GitResult = { stdout, stderr, code };
  if (code !== 0 && !opts.allowFail) {
    throw new Error(`git ${args[0]} failed (${code}): ${redact(stderr.trim() || stdout.trim(), opts.auth)}`);
  }
  return result;
}

// A daemon shares each bare repository across its jobs. Serialize the complete
// mutation, including existence checks and worktree registration/pruning.
const mirrorMutations = new Map<string, Promise<void>>();

async function mutateMirror<T>(gitDir: string, mutate: () => Promise<T>): Promise<T> {
  const key = resolve(gitDir);
  const previous = mirrorMutations.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  mirrorMutations.set(key, current);
  await previous;
  try {
    return await mutate();
  } finally {
    release();
    if (mirrorMutations.get(key) === current) mirrorMutations.delete(key);
  }
}

export async function ensureMirror(cfg: Pick<GlobalConfig, "work_dir">, repo: RepoConfig, auth?: GitAuth): Promise<string> {
  const dest = resolve(mirrorDir(cfg, repo.name));
  return mutateMirror(dest, async () => {
    if (!existsSync(resolve(dest, "HEAD"))) {
      await mkdir(dirname(dest), { recursive: true });
      // Bare clone tracking branches only; PR heads are fetched one at a time.
      await runGit(["clone", "--bare", repo.clone_url, dest], { auth });
      await runGit(["config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*"], { cwd: dest });
    } else {
      await runGit(["remote", "set-url", "origin", repo.clone_url], { cwd: dest, auth, allowFail: true });
      await runGit(["fetch", "--prune", "origin"], { cwd: dest, auth });
    }
    return dest;
  });
}

export async function fetchJobRefs(gitDir: string, pr: PullRequestInfo, auth?: GitAuth): Promise<void> {
  return mutateMirror(gitDir, async () => {
    await runGit(["fetch", "origin", `+refs/pull/${pr.number}/head:refs/pull/${pr.number}/head`], {
      cwd: gitDir,
      auth,
      allowFail: true,
    });
    await runGit(["fetch", "origin", `+refs/heads/${pr.base_ref}:refs/heads/${pr.base_ref}`], {
      cwd: gitDir,
      auth,
      allowFail: true,
    });
  });
}

export async function resolveCommit(gitDir: string, rev: string): Promise<string> {
  const tries = [rev, `${rev}^{commit}`, `refs/heads/${rev}`, `refs/remotes/origin/${rev}`];
  for (const t of tries) {
    const r = await runGit(["rev-parse", "--verify", t], { cwd: gitDir, allowFail: true });
    if (r.code === 0) {
      const sha = r.stdout.trim();
      if (/^[0-9a-f]{40}$/.test(sha)) return sha;
    }
  }
  throw new Error(`cannot resolve commit ${rev}`);
}

export async function mergeBaseSha(gitDir: string, baseRef: string, headSha: string): Promise<string> {
  const base = await resolveCommit(gitDir, baseRef);
  const r = await runGit(["merge-base", base, headSha], { cwd: gitDir });
  const sha = r.stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`merge-base produced ${sha}`);
  return sha;
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * A plain branch name as `git check-ref-format --branch` accepts it, minus anything that could act as a
 * revision expression, option, URL, or path: no `..`, `@{`, `~^:?*[\`, whitespace, leading `-`/`/`, `refs/` prefix.
 */
export function isPlainBranchName(name: string): boolean {
  if (name.length === 0 || name.length > 200) return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(name)) return false;
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".") || name.startsWith("refs/")) return false;
  if (name.includes("..") || name.includes("//") || name === "@" || name === "HEAD") return false;
  return name.split("/").every(part => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));
}

/** Fetch one named branch from the configured origin; true when origin has it. */
export async function fetchBranch(gitDir: string, branch: string, auth?: GitAuth): Promise<boolean> {
  if (!isPlainBranchName(branch)) throw new Error("invalid branch name");
  const check = await runGit(["check-ref-format", "--branch", branch], { allowFail: true });
  if (check.code !== 0) throw new Error("invalid branch name");
  return mutateMirror(gitDir, async () => {
    const r = await runGit(["fetch", "--no-tags", "origin", "--", `+refs/heads/${branch}:refs/heads/${branch}`], { cwd: gitDir, auth, allowFail: true });
    return r.code === 0;
  });
}

/** Full SHA of `refs/heads/<branch>` in the mirror, or null. */
export async function branchSha(gitDir: string, branch: string): Promise<string | null> {
  if (!isPlainBranchName(branch)) return null;
  const r = await runGit(["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/heads/${branch}^{commit}`], { cwd: gitDir, allowFail: true });
  const sha = r.stdout.trim();
  return r.code === 0 && FULL_SHA.test(sha) ? sha : null;
}

/** True when the mirror holds this exact commit; fetches it by id from origin when absent. Never resolves names. */
export async function ensureCommit(gitDir: string, sha: string, auth?: GitAuth): Promise<boolean> {
  if (!FULL_SHA.test(sha)) return false;
  const has = async () => (await runGit(["cat-file", "-e", `${sha}^{commit}`], { cwd: gitDir, allowFail: true })).code === 0;
  if (await has()) return true;
  await mutateMirror(gitDir, () => runGit(["fetch", "--no-tags", "origin", "--", sha], { cwd: gitDir, auth, allowFail: true }));
  return has();
}

export async function isAncestorCommit(gitDir: string, ancestor: string, descendant: string): Promise<boolean> {
  const r = await runGit(["merge-base", "--is-ancestor", ancestor, descendant], { cwd: gitDir, allowFail: true });
  return r.code === 0;
}

/** merge-base of two pinned commits; null for unrelated histories. */
export async function mergeBaseOf(gitDir: string, a: string, b: string): Promise<string | null> {
  const r = await runGit(["merge-base", a, b], { cwd: gitDir, allowFail: true });
  const sha = r.stdout.trim();
  return r.code === 0 && FULL_SHA.test(sha) ? sha : null;
}

export async function addDetachedWorktree(gitDir: string, tree: string, headSha: string): Promise<void> {
  return mutateMirror(gitDir, async () => {
    const dest = resolve(tree);
    if (existsSync(dest)) {
      await runGit(["worktree", "remove", "--force", dest], { cwd: gitDir, allowFail: true });
      if (existsSync(dest)) await rm(dest, { recursive: true, force: true });
    }
    await mkdir(dirname(dest), { recursive: true });
    await runGit(["worktree", "add", "--detach", dest, headSha], { cwd: gitDir });
  });
}

export async function removeDetachedWorktree(gitDir: string, tree: string): Promise<void> {
  return mutateMirror(gitDir, async () => {
    const dest = resolve(tree);
    await runGit(["worktree", "remove", "--force", dest], { cwd: gitDir, allowFail: true });
    await runGit(["worktree", "prune"], { cwd: gitDir, allowFail: true });
    if (existsSync(dest)) await rm(dest, { recursive: true, force: true });
    await runGit(["worktree", "prune"], { cwd: gitDir, allowFail: true });
  });
}

/** `git worktree prune` then `git gc --prune` (default grace) under the same lock as fetch/worktree add. */
export async function pruneAndGcMirror(gitDir: string): Promise<void> {
  return mutateMirror(gitDir, async () => {
    if (!existsSync(gitDir)) return;
    await runGit(["worktree", "prune"], { cwd: gitDir, allowFail: true });
    await runGit(["gc", "--prune=2.weeks.ago"], { cwd: gitDir, allowFail: true });
  });
}

/** Delete a bare mirror under the same per-mirror lock as fetch/worktree add. */
export async function deleteMirror(gitDir: string): Promise<void> {
  const dest = resolve(gitDir);
  return mutateMirror(dest, async () => {
    if (existsSync(dest)) await rm(dest, { recursive: true, force: true });
  });
}
