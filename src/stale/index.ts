import { existsSync } from "node:fs";
import type { CommitComparison, ComparisonFile, IssueComment } from "../github/client.ts";
import type { RepoConfig } from "../lib/types.ts";
import { getPack } from "../packs/index.ts";
import { isAncestorCommit, mergeBaseOf, runGit } from "../prepare/mirror.ts";
import { setFluxStatus, statusEnabled, type StatusGitHub } from "../post/status.ts";

export const STALE_REVIEW_MARKER = "<!-- open-review-bot:stale:v1 -->";
const LEGACY_STALE_REVIEW_MARKER = "<!-- flux-review:stale:v1 -->";

export type StaleReviewGitHub = StatusGitHub & {
  listIssueComments(repo: string, pr: number): Promise<IssueComment[]>;
  createIssueComment(repo: string, pr: number, body: string): Promise<{ id: number }>;
  updateIssueComment(repo: string, commentId: number, body: string): Promise<void>;
  /** API comparison is retained only for direct callers without a local mirror. */
  isAncestor?(repo: string, ancestor: string, descendant: string): Promise<boolean>;
  compareCommits?(repo: string, ancestor: string, descendant: string): Promise<CommitComparison>;
};

export type StaleReviewLocal = {
  gitDir: string;
  baseSha: string;
  /** Local bare-mirror base branch; preferred over the API's pinned base SHA. */
  baseRef?: string;
};

export type StaleReviewOptions = {
  gh: StaleReviewGitHub;
  repo: string;
  repoConfig: RepoConfig;
  pr: number;
  baseRef: string;
  baseSha?: string;
  headSha: string;
  reviewedHeads: readonly string[];
  maxCommits: number;
  maxLines: number;
  local?: StaleReviewLocal;
  log?: (message: string) => void;
  statusEnabled?: boolean;
  mentionHandle?: string;
  baselinePassed?: (baselineSha: string) => boolean | undefined;
};

export type StaleReviewResult = {
  baseline_sha: string | null;
  commits: number;
  lines: number;
  stale: boolean;
  /** False means the local mirror was unavailable and this head should be retried. */
  checked: boolean;
};

type Measurement = {
  baseline_sha: string | null;
  commits: number;
  lines: number;
  checked: boolean;
};

/**
 * Checks only an already-covered PR head. It never queues a job: an operator
 * mention or the normal review flow must request any re-review.
 */
export async function checkStaleReview(opts: StaleReviewOptions): Promise<StaleReviewResult> {
  const { gh, repo, repoConfig, pr, baseRef, headSha, maxCommits, maxLines, log } = opts;
  if (!statusEnabled(repoConfig, baseRef)) return result(null, 0, 0, false, true);

  const measured = opts.local
    ? await measureLocal(opts)
    : await measureApi(opts);
  if (!measured.checked || !measured.baseline_sha) {
    return result(measured.baseline_sha, measured.commits, measured.lines, false, measured.checked);
  }

  const stale = measured.commits > maxCommits || measured.lines > maxLines;
  if (stale) {
    const body = staleCommentBody(measured.baseline_sha, measured.commits, measured.lines, maxCommits, maxLines, opts.mentionHandle);
    try {
      await upsertStaleComment(gh, repo, pr, body);
    } catch (error) {
      log?.(`stale review marker ${repo}#${pr}: ${error instanceof Error ? error.message : String(error)}`);
    }
    await setFluxStatus(
      gh,
      repoConfig,
      repo,
      baseRef,
      headSha,
      "pending",
      `open-review-bot review stale: ${measured.commits} commits, ${measured.lines} code lines since ${shortSha(measured.baseline_sha)}`,
      log,
      opts.statusEnabled !== false,
    );
  } else if (opts.baselinePassed?.(measured.baseline_sha) !== false) {
    // Never replace a failing baseline review status with success (for example after a restart).
    await setFluxStatus(gh, repoConfig, repo, baseRef, headSha, "success", "open-review-bot review passed", log, opts.statusEnabled !== false);
  }
  return result(measured.baseline_sha, measured.commits, measured.lines, stale, true);
}

export function changedCodeLines(files: readonly ComparisonFile[], pack: RepoConfig["pack"]): number {
  const generated = getPack(pack).generatedGlobs;
  let total = 0;
  for (const file of files) {
    if (excludedPath(file.filename, generated)) continue;
    const additions = Number.isFinite(file.additions) ? Math.max(0, file.additions) : 0;
    const deletions = Number.isFinite(file.deletions) ? Math.max(0, file.deletions) : 0;
    total += additions + deletions;
  }
  return total;
}

export function excludedPath(path: string, generated: readonly string[]): boolean {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//, "");
  if (/^docs(?:\/|$)/i.test(normalized) && /\.md$/i.test(normalized)) return true;
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  if (/^(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lock(?:b)?|go\.sum|cargo\.lock|composer\.lock|gemfile\.lock|podfile\.lock)$/.test(base)) return true;
  if (base.endsWith(".lock")) return true;
  return generated.some(glob => globMatch(glob, normalized));
}

async function measureLocal(opts: StaleReviewOptions): Promise<Measurement> {
  const local = opts.local!;
  if (!existsSync(local.gitDir)) return { baseline_sha: null, commits: 0, lines: 0, checked: false };
  const baseRevision = local.baseRef ?? local.baseSha;
  if (!(await hasCommit(local.gitDir, opts.headSha)) || !(await hasRevision(local.gitDir, baseRevision))) {
    return { baseline_sha: null, commits: 0, lines: 0, checked: false };
  }
  const mergeBase = await mergeBaseOf(local.gitDir, baseRevision, opts.headSha);
  if (!mergeBase) return { baseline_sha: null, commits: 0, lines: 0, checked: true };

  let selected: { sha: string; commits: number } | null = null;
  for (const candidate of opts.reviewedHeads) {
    if (!candidate || !(await hasCommit(local.gitDir, candidate))) continue;
    if (!(await isAncestorCommit(local.gitDir, candidate, opts.headSha))) continue;
    // A review of a head already contained in the PR base covered no PR commit.
    if (await isAncestorCommit(local.gitDir, candidate, mergeBase)) continue;
    const commits = await commitCount(local.gitDir, candidate, opts.headSha);
    if (commits === null) return { baseline_sha: null, commits: 0, lines: 0, checked: false };
    if (!selected || commits < selected.commits) selected = { sha: candidate, commits };
  }
  if (!selected) return { baseline_sha: null, commits: 0, lines: 0, checked: true };
  const lines = await localChangedCodeLines(local.gitDir, selected.sha, opts.headSha, opts.repoConfig.pack);
  if (lines === null) return { baseline_sha: null, commits: 0, lines: 0, checked: false };
  return { baseline_sha: selected.sha, commits: selected.commits, lines, checked: true };
}

async function measureApi(opts: StaleReviewOptions): Promise<Measurement> {
  if (!opts.gh.isAncestor || !opts.gh.compareCommits) return { baseline_sha: null, commits: 0, lines: 0, checked: true };
  let baseline: string | null = null;
  let comparison: CommitComparison | null = null;
  for (const candidate of opts.reviewedHeads) {
    if (!candidate || candidate === opts.headSha) {
      if (candidate === opts.headSha) {
        baseline = candidate;
        comparison = { status: "identical", ahead_by: 0, total_commits: 0, files: [] };
        break;
      }
      continue;
    }
    try {
      if (!(await opts.gh.isAncestor(opts.repo, candidate, opts.headSha))) continue;
      const current = await opts.gh.compareCommits(opts.repo, candidate, opts.headSha);
      const commits = comparisonCommitCount(current);
      const previous = comparison ? comparisonCommitCount(comparison) : Number.MAX_SAFE_INTEGER;
      if (!baseline || commits < previous) {
        baseline = candidate;
        comparison = current;
      }
    } catch (error) {
      opts.log?.(`stale review comparison ${opts.repo}#${opts.pr} from ${candidate}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!baseline || !comparison) return { baseline_sha: null, commits: 0, lines: 0, checked: true };
  const commits = comparisonCommitCount(comparison);
  return { baseline_sha: baseline, commits, lines: changedCodeLines(comparison.files, opts.repoConfig.pack), checked: true };
}
function comparisonCommitCount(comparison: CommitComparison): number {
  return comparison.total_commits > 0 ? comparison.total_commits : comparison.ahead_by;
}


async function hasRevision(gitDir: string, revision: string): Promise<boolean> {
  const result = await runGit(["rev-parse", "--verify", `${revision}^{commit}`], { cwd: gitDir, allowFail: true });
  return result.code === 0;
}

async function hasCommit(gitDir: string, sha: string): Promise<boolean> {
  if (!/^[0-9a-f]{40}$/i.test(sha)) return false;
  const result = await runGit(["cat-file", "-e", `${sha}^{commit}`], { cwd: gitDir, allowFail: true });
  return result.code === 0;
}

async function commitCount(gitDir: string, ancestor: string, descendant: string): Promise<number | null> {
  const result = await runGit(["rev-list", "--count", `${ancestor}..${descendant}`], { cwd: gitDir, allowFail: true });
  if (result.code !== 0) return null;
  const count = Number(result.stdout.trim());
  return Number.isInteger(count) && count >= 0 ? count : null;
}

async function localChangedCodeLines(gitDir: string, ancestor: string, descendant: string, pack: RepoConfig["pack"]): Promise<number | null> {
  const result = await runGit(["diff", "--numstat", "-z", "--no-ext-diff", "--no-textconv", `${ancestor}...${descendant}`, "--"], { cwd: gitDir, allowFail: true });
  if (result.code !== 0) return null;
  const fields = result.stdout.split("\0");
  const files: ComparisonFile[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]!;
    if (!entry) continue;
    const tab1 = entry.indexOf("\t");
    const tab2 = tab1 === -1 ? -1 : entry.indexOf("\t", tab1 + 1);
    if (tab1 === -1 || tab2 === -1) continue;
    const additions = Number(entry.slice(0, tab1));
    const deletions = Number(entry.slice(tab1 + 1, tab2));
    const pathPart = entry.slice(tab2 + 1);
    if (pathPart === "") {
      const newPath = fields[i + 2];
      i += 2;
      if (!newPath) continue;
      files.push({ filename: newPath, additions, deletions });
    } else {
      files.push({ filename: pathPart, additions, deletions });
    }
  }
  return changedCodeLines(files, pack);
}

async function upsertStaleComment(gh: StaleReviewGitHub, repo: string, pr: number, body: string): Promise<void> {
  const comments = await gh.listIssueComments(repo, pr);
  const existing = comments.find(comment =>
    comment.body.includes(STALE_REVIEW_MARKER) || comment.body.includes(LEGACY_STALE_REVIEW_MARKER),
  );
  if (existing) {
    await gh.updateIssueComment(repo, existing.id, body);
  } else {
    await gh.createIssueComment(repo, pr, body);
  }
}

function staleCommentBody(baseline: string, commits: number, lines: number, maxCommits: number, maxLines: number, mentionHandle = "open-review-bot"): string {
  const handle = mentionHandle.trim().replace(/^@/, "") || "open-review-bot";
  return `${STALE_REVIEW_MARKER}\nopen-review-bot is stale: **${commits} commit${commits === 1 ? "" : "s"}** and **${lines} changed code line${lines === 1 ? "" : "s"}** landed since the last completed review (${shortSha(baseline)}).\n\nPlease request a fresh review on this head with **@${handle} full review**. The review is not queued automatically. Thresholds: more than ${maxCommits} commits or ${maxLines} changed code lines.`;
}

function result(baseline_sha: string | null, commits: number, lines: number, stale: boolean, checked: boolean): StaleReviewResult {
  return { baseline_sha, commits, lines, stale, checked };
}

function shortSha(sha: string): string {
  return sha.slice(0, 12);
}

function globMatch(glob: string, path: string): boolean {
  let source = "^";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        source += "(?:.*/)?";
      } else {
        source += ".*";
      }
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += /[\\^$+?.()|[\]{}]/.test(char) ? `\\${char}` : char;
    }
  }
  return new RegExp(`${source}$`).test(path);
}
