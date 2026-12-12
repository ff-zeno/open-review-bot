import { Database } from "bun:sqlite";
import { runGit } from "../prepare/mirror.ts";

export type ReviewedHead = { sha: string; kind: "pre_pr" | "pull_request"; pr?: number | null; base?: string | null };

export type CoverageResult = {
  uncoveredDiff: string;
  coveredHunks: number;
  uncoveredHunks: number;
  coveredBy: Record<string, number[]>;
  summary: string;
};

type ReviewedHeadRow = {
  sha: unknown;
  kind: unknown;
  pr: unknown;
  since_sha: unknown;
  base_sha: unknown;
};

type AddedLine = {
  newLine: number;
};

type DiffHunk = {
  header: string;
  lines: string[];
  addedLines: AddedLine[];
};

type DiffFile = {
  header: string[];
  path: string | null;
  hunks: DiffHunk[];
};

type HunkOutcome = {
  covered: boolean;
  prs: Set<number>;
  prePrHeads: Set<string>;
};

type ReviewedCoverage = {
  head: ReviewedHead;
  commits: Set<string>;
  usedFallback: boolean;
};

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const BLAME_HEADER = /^([0-9a-f]{40}) (\d+) (\d+)(?: (\d+))?$/i;

/**
 * Load only completed jobs which have a durable review result.
 *
 * The result table is joined rather than trusting a job's state alone: a
 * completed job without a stored review is not evidence that its head was
 * reviewed. Incremental reviews cover from since_sha; full reviews cover from
 * the job's pinned base_sha.
 */
export async function loadReviewedHeads(dbPath: string, repo: string): Promise<ReviewedHead[]> {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.query(`
      SELECT j.head_sha AS sha, j.kind AS kind, j.pr AS pr,
             j.since_sha AS since_sha, j.base_sha AS base_sha
      FROM jobs j
      INNER JOIN review_results r ON r.job_id = j.id
      WHERE j.repo = ?
        AND j.state = 'completed'
        AND j.kind IN ('pre_pr', 'pull_request')
      ORDER BY j.updated_at, j.id
    `).all(repo) as ReviewedHeadRow[];

    return rows.flatMap(row => {
      if (typeof row.sha !== "string") return [];
      if (row.kind !== "pre_pr" && row.kind !== "pull_request") return [];
      const pr = typeof row.pr === "number" && Number.isSafeInteger(row.pr) ? row.pr : null;
      const since = typeof row.since_sha === "string" && row.since_sha ? row.since_sha : null;
      const base = since ?? (typeof row.base_sha === "string" && row.base_sha ? row.base_sha : null);
      return [{ sha: row.sha, kind: row.kind, pr, base }];
    });
  } finally {
    db.close();
  }
}

/**
 * Find release hunks whose added lines were already reviewed.
 *
 * Deleted-only hunks are deliberately treated as uncovered: there are no
 * lines at the release head for git blame to attribute, so this errs toward
 * running local lanes rather than silently skipping a deletion.
 */
export async function computeReleaseCoverage(opts: {
  gitDir: string;
  headSha: string;
  baseSha: string;
  diff: string;
  reviewed: ReviewedHead[];
}): Promise<CoverageResult> {
  const files = parseDiff(opts.diff);
  const reviewed = await validReviewedHeads(opts.gitDir, opts.reviewed);
  const paths = [...new Set(files.flatMap(file => file.path ? [file.path] : []))];
  const blames = reviewed.length > 0
    ? await collectBlames(opts.gitDir, opts.headSha, paths)
    : new Map<string, Map<number, string>>();
  const blamedCommits = collectBlamedCommits(files, blames);
  const reviewedCoverage = reviewed.length > 0
    ? await reviewedReachableCommits(opts.gitDir, opts.baseSha, reviewed, blamedCommits)
    : [];
  const coveredByCommit = new Map<string, ReviewedHead[]>();
  let fallbackBases = 0;
  for (const coverage of reviewedCoverage) {
    if (coverage.usedFallback) fallbackBases++;
    for (const commit of coverage.commits) {
      const heads = coveredByCommit.get(commit) ?? [];
      heads.push(coverage.head);
      coveredByCommit.set(commit, heads);
    }
  }

  const coveredBy: Record<string, number[]> = {};
  const uncoveredFiles: Array<{ file: DiffFile; uncovered: DiffHunk[] }> = [];
  const prePrReviews = new Set<string>();
  let coveredHunks = 0;
  let uncoveredHunks = 0;

  for (const file of files) {
    const blame = file.path ? blames.get(file.path) ?? new Map<number, string>() : new Map<number, string>();
    const uncovered: DiffHunk[] = [];
    const filePrs = new Set<number>();

    for (const hunk of file.hunks) {
      const outcome = classifyHunk(hunk, blame, coveredByCommit);
      if (outcome.covered) {
        coveredHunks++;
        for (const pr of outcome.prs) filePrs.add(pr);
        for (const head of outcome.prePrHeads) prePrReviews.add(head);
      } else {
        uncoveredHunks++;
        uncovered.push(hunk);
      }
    }

    if (uncovered.length > 0) uncoveredFiles.push({ file, uncovered });
    if (file.hunks.length > 0 && file.hunks.some(hunk => !uncovered.includes(hunk))) {
      coveredBy[file.path ?? ""] = [...filePrs].sort((a, b) => a - b);
    }
  }

  const uncoveredDiff = renderUncoveredDiff(uncoveredFiles, opts.diff.endsWith("\n"));
  const prs = [...new Set(Object.values(coveredBy).flat())].sort((a, b) => a - b);
  const reviewSources: string[] = [];
  if (prePrReviews.size > 0) {
    reviewSources.push(`${prePrReviews.size} pre-PR review${prePrReviews.size === 1 ? "" : "s"}`);
  }
  if (prs.length > 0) reviewSources.push(`PR reviews ${prs.map(pr => `#${pr}`).join(", ")}`);
  const reviewedRefs = reviewSources.length > 0 ? ` (${reviewSources.join("; ")})` : "";
  const fallbackNote = fallbackBases > 0
    ? `; ${fallbackBases} reviewed head${fallbackBases === 1 ? "" : "s"} lacked an available review base and fell back to the release base`
    : "";

  return {
    uncoveredDiff,
    coveredHunks,
    uncoveredHunks,
    coveredBy,
    summary: `local lanes skipped for ${coveredHunks} hunks already reviewed${reviewedRefs}${fallbackNote}`,
  };
}

function classifyHunk(
  hunk: DiffHunk,
  blame: Map<number, string>,
  coveredByCommit: Map<string, ReviewedHead[]>,
): HunkOutcome {
  // A deletion has no final-head line to blame. Keep it in local review.
  if (hunk.addedLines.length === 0) return { covered: false, prs: new Set<number>(), prePrHeads: new Set<string>() };

  const prs = new Set<number>();
  const prePrHeads = new Set<string>();
  for (const added of hunk.addedLines) {
    const commit = blame.get(added.newLine);
    const heads = commit ? coveredByCommit.get(commit.toLowerCase()) : undefined;
    if (!heads) return { covered: false, prs: new Set<number>(), prePrHeads: new Set<string>() };
    for (const head of heads) {
      if (head.kind === "pre_pr") prePrHeads.add(head.sha);
      if (typeof head.pr === "number" && Number.isSafeInteger(head.pr)) prs.add(head.pr);
    }
  }
  return { covered: true, prs, prePrHeads };
}

async function validReviewedHeads(gitDir: string, heads: ReviewedHead[]): Promise<ReviewedHead[]> {
  const objectNames = [...new Set(heads.map(head => head.sha).filter(sha => /^[0-9a-f]+$/i.test(sha)))];
  if (objectNames.length === 0) return [];
  const result = await runGitWithInput(["cat-file", "--batch-check"], gitDir, `${objectNames.join("\n")}\n`);
  if (result.code !== 0) return [];

  const commits = new Set<string>();
  for (const line of result.stdout.split(/\r?\n/)) {
    const fields = line.split(" ");
    if (fields[1] === "commit" && fields[0]) commits.add(fields[0].toLowerCase());
  }
  return heads.filter(head => commits.has(head.sha.toLowerCase()));
}

async function reviewedReachableCommits(
  gitDir: string,
  releaseBase: string,
  heads: ReviewedHead[],
  targets: Set<string>,
): Promise<ReviewedCoverage[]> {
  const results: Array<ReviewedCoverage | undefined> = Array.from({ length: heads.length });
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < heads.length) {
      const index = next++;
      const head = heads[index]!;
      results[index] = await reviewedHeadCommits(gitDir, releaseBase, head, targets);
    }
  };
  const workers = Math.min(8, heads.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results.filter((result): result is ReviewedCoverage => result !== undefined);
}

async function reviewedHeadCommits(
  gitDir: string,
  releaseBase: string,
  head: ReviewedHead,
  targets: Set<string>,
): Promise<ReviewedCoverage> {
  const requestedBase = typeof head.base === "string" && head.base ? head.base : null;
  const first = await revList(gitDir, head.sha, requestedBase, releaseBase, targets);
  if (first.code === 0) {
    return { head, commits: first.commits, usedFallback: requestedBase === null };
  }

  // A legacy row or a pruned mirror may not contain the review's boundary.
  // Retry against the release base rather than losing all coverage for it.
  const fallback = requestedBase === null
    ? first
    : await revList(gitDir, head.sha, null, releaseBase, targets);
  return { head, commits: fallback.commits, usedFallback: requestedBase !== null || fallback.code !== 0 };
}

async function revList(
  gitDir: string,
  head: string,
  reviewBase: string | null,
  releaseBase: string,
  targets: Set<string>,
): Promise<{ code: number; commits: Set<string> }> {
  const args = ["rev-list", head, `^${reviewBase ?? releaseBase}`];
  if (reviewBase !== null && reviewBase !== releaseBase) args.push(`^${releaseBase}`);
  const result = await runGit(args, { cwd: gitDir, allowFail: true });
  const commits = new Set<string>();
  if (result.code === 0) {
    for (const sha of result.stdout.split(/\r?\n/)) {
      const normalized = sha.toLowerCase();
      if (targets.has(normalized)) commits.add(normalized);
    }
  }
  return { code: result.code, commits };
}

function collectBlamedCommits(files: DiffFile[], blames: Map<string, Map<number, string>>): Set<string> {
  const commits = new Set<string>();
  for (const file of files) {
    const blame = file.path ? blames.get(file.path) : undefined;
    if (!blame) continue;
    for (const hunk of file.hunks) {
      for (const added of hunk.addedLines) {
        const commit = blame.get(added.newLine);
        if (commit) commits.add(commit.toLowerCase());
      }
    }
  }
  return commits;
}

async function collectBlames(gitDir: string, headSha: string, paths: string[]): Promise<Map<string, Map<number, string>>> {
  const blames = new Map<string, Map<number, string>>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < paths.length) {
      const path = paths[next++]!;
      blames.set(path, await blamePorcelain(gitDir, headSha, path));
    }
  };
  const workers = Math.min(8, paths.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return blames;
}

async function runGitWithInput(args: string[], cwd: string, input: string): Promise<{ stdout: string; stderr: string; code: number }> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  proc.stdin.write(input);
  proc.stdin.end();
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

async function blamePorcelain(gitDir: string, headSha: string, path: string): Promise<Map<number, string>> {
  const result = await runGit(["blame", "--porcelain", headSha, "--", path], { cwd: gitDir, allowFail: true });
  if (result.code !== 0) return new Map<number, string>();

  const lines = new Map<number, string>();
  let finalLine = 0;
  let commit: string | undefined;
  for (const line of result.stdout.split("\n")) {
    const header = BLAME_HEADER.exec(line);
    if (header) {
      commit = header[1];
      finalLine = Number(header[3]);
      continue;
    }
    if (line.startsWith("\t")) {
      if (commit && finalLine > 0) lines.set(finalLine, commit);
      finalLine++;
    }
  }
  return lines;
}

function parseDiff(diff: string): DiffFile[] {
  const lines = diff.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const files: DiffFile[] = [];
  let current: DiffFile | undefined;
  let hunk: DiffHunk | undefined;
  let newLine = 0;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      current = { header: [line], path: null, hunks: [] };
      files.push(current);
      hunk = undefined;
      continue;
    }

    // Git's normal unified format always has a diff --git header. This
    // fallback keeps a standalone ---/+++ patch useful for callers too.
    if (!current && line.startsWith("--- ")) {
      current = { header: [line], path: null, hunks: [] };
      files.push(current);
      hunk = undefined;
      continue;
    }
    if (!current) continue;

    const hunkHeader = HUNK_HEADER.exec(line);
    if (hunkHeader) {
      hunk = { header: line, lines: [], addedLines: [] };
      current.hunks.push(hunk);
      newLine = Number(hunkHeader[3]);
      continue;
    }

    if (!hunk) {
      current.header.push(line);
      if (line.startsWith("+++ ")) current.path = parsePatchPath(line.slice(4));
      continue;
    }

    hunk.lines.push(line);
    if (line.startsWith("+")) {
      hunk.addedLines.push({ newLine });
      newLine++;
    } else if (line.startsWith(" ")) {
      newLine++;
    }
  }

  return files;
}

function parsePatchPath(raw: string): string | null {
  const value = raw.replace(/\r$/, "");
  if (value === "/dev/null") return null;
  const path = value.startsWith('"') ? decodeGitQuotedPath(value) : value;
  if (path === "/dev/null") return null;
  return path.startsWith("b/") ? path.slice(2) : path;
}

function decodeGitQuotedPath(value: string): string {
  let end = value.length;
  if (value.endsWith('"')) end--;
  let decoded = "";
  for (let i = 1; i < end; i++) {
    const char = value[i];
    if (char !== "\\") {
      decoded += char;
      continue;
    }
    const next = value[++i];
    if (next === undefined) break;
    const escapes: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\x0b", f: "\f", r: "\r", "\\": "\\", '"': '"' };
    if (escapes[next] !== undefined) {
      decoded += escapes[next]!;
      continue;
    }
    if (/^[0-7]$/.test(next)) {
      let octal = next;
      while (octal.length < 3 && i + 1 < end && /^[0-7]$/.test(value[i + 1]!)) octal += value[++i];
      decoded += String.fromCharCode(Number.parseInt(octal, 8));
      continue;
    }
    decoded += next;
  }
  return decoded;
}

function renderUncoveredDiff(files: Array<{ file: DiffFile; uncovered: DiffHunk[] }>, hadFinalNewline: boolean): string {
  if (files.length === 0) return "";
  const lines: string[] = [];
  for (const { file, uncovered } of files) {
    lines.push(...file.header);
    for (const hunk of uncovered) lines.push(hunk.header, ...hunk.lines);
  }
  // A trailing newline is conventional for a patch and is accepted even when
  // the source diff omitted one. Keep the argument to make that choice clear.
  return `${lines.join("\n")}${hadFinalNewline || lines.length > 0 ? "\n" : ""}`;
}
