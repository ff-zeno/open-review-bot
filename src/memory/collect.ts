import type { Database } from "bun:sqlite";
import { fingerprint } from "../post/fingerprint.ts";
import type { Review } from "../lib/types.ts";
import { DROP_REFUTED_BEFORE, DROP_STILL_OPEN_PREFIX, DROP_WONTFIX_PREFIX, type PriorFinding } from "./types.ts";

export interface CollectPriorInput {
  repo: string;
  /** Same PR, and for a release PR the source PRs. */
  prs: readonly number[];
  /** Optional reviewed heads (pre-PR or extra commits). */
  heads?: readonly string[];
}

type JobReviewRow = {
  id: string;
  pr: number | null;
  head_sha: string;
  review_json: string;
  completed_at: string;
};

type MemoryRow = {
  repo: string;
  fingerprint: string;
  file: string;
  line: number | null;
  title: string;
  outcome: string;
  reason: string | null;
  first_raised_pr: number | null;
  source_pr: number | null;
  source_job_id: string;
  html_url: string | null;
  updated_at: string;
};

function reviewUrl(repo: string, pr: number | null): string | undefined {
  if (pr == null) return undefined;
  return `https://github.com/${repo}/pull/${pr}`;
}

function asReview(raw: string): Review | null {
  try {
    const v = JSON.parse(raw) as Review;
    if (v == null || typeof v !== "object" || !Array.isArray(v.findings) || !Array.isArray(v.dropped)) return null;
    return v;
  } catch {
    return null;
  }
}

function isRefutedDrop(reason: string): boolean {
  const r = reason.toLowerCase();
  return r.includes("refut") || r.startsWith(DROP_REFUTED_BEFORE.toLowerCase());
}

/**
 * Earlier completed reviews of `repo` for the given PR numbers and/or heads,
 * plus won't-fix rows from `finding_memory`. Later reviews overwrite the same
 * fingerprint; table won't-fix always wins.
 */
export function collectPriorFindings(db: Database, input: CollectPriorInput): PriorFinding[] {
  const prs = [...new Set(input.prs.filter(n => Number.isInteger(n) && n > 0))];
  const heads = [...new Set((input.heads ?? []).filter(h => h.length > 0))];
  const byFp = new Map<string, PriorFinding>();

  if (prs.length > 0 || heads.length > 0) {
    const clauses: string[] = [];
    const args: (string | number)[] = [input.repo];
    if (prs.length > 0) {
      clauses.push(`j.pr IN (${prs.map(() => "?").join(", ")})`);
      args.push(...prs);
    }
    if (heads.length > 0) {
      clauses.push(`j.head_sha IN (${heads.map(() => "?").join(", ")})`);
      args.push(...heads);
    }
    const rows = db.query(
      `SELECT j.id, j.pr, j.head_sha, r.review_json, r.completed_at
       FROM jobs j
       JOIN review_results r ON r.job_id = j.id
       WHERE j.repo = ? AND j.state = 'completed' AND (${clauses.join(" OR ")})
       ORDER BY r.completed_at ASC, j.id ASC`,
    ).all(...args) as JobReviewRow[];

    for (const row of rows) {
      const review = asReview(row.review_json);
      if (!review) continue;
      const url = reviewUrl(input.repo, row.pr);
      for (const f of review.findings) {
        const fp = fingerprint(f.file, f.line, f.title);
        const prev = byFp.get(fp);
        byFp.set(fp, {
          repo: input.repo,
          fingerprint: fp,
          file: f.file,
          line: f.line,
          title: f.title,
          outcome: "posted",
          first_raised_pr: prev?.first_raised_pr ?? row.pr,
          source_pr: row.pr,
          source_job_id: row.id,
          ...(url ? { url } : {}),
          ...(f.priority ? { priority: f.priority } : {}),
        });
      }
      for (const d of review.dropped) {
        const fp = fingerprint(d.file, d.line ?? null, d.title);
        if (d.reason.startsWith(DROP_WONTFIX_PREFIX)) {
          byFp.set(fp, {
            repo: input.repo,
            fingerprint: fp,
            file: d.file,
            line: d.line ?? null,
            title: d.title,
            outcome: "wontfix",
            reason: d.reason.slice(DROP_WONTFIX_PREFIX.length).trim(),
            first_raised_pr: byFp.get(fp)?.first_raised_pr ?? row.pr,
            source_pr: row.pr,
            source_job_id: row.id,
          });
          continue;
        }
        if (d.reason.startsWith(DROP_STILL_OPEN_PREFIX)) continue;
        if (!isRefutedDrop(d.reason)) continue;
        if (byFp.get(fp)?.outcome === "posted" || byFp.get(fp)?.outcome === "wontfix") continue;
        byFp.set(fp, {
          repo: input.repo,
          fingerprint: fp,
          file: d.file,
          line: d.line ?? null,
          title: d.title,
          outcome: "refuted",
          reason: d.reason,
          first_raised_pr: byFp.get(fp)?.first_raised_pr ?? row.pr,
          source_pr: row.pr,
          source_job_id: row.id,
          ...(url ? { url } : {}),
        });
      }
    }
  }

  let table: MemoryRow[] = [];
  try {
    table = db.query(
      `SELECT repo, fingerprint, file, line, title, outcome, reason, first_raised_pr, source_pr, source_job_id, html_url, updated_at
       FROM finding_memory WHERE repo = ?`,
    ).all(input.repo) as MemoryRow[];
  } catch {
    table = [];
  }
  for (const row of table) {
    if (row.outcome !== "posted" && row.outcome !== "refuted" && row.outcome !== "fixed" && row.outcome !== "wontfix") {
      continue;
    }
    const prev = byFp.get(row.fingerprint);
    byFp.set(row.fingerprint, {
      repo: row.repo,
      fingerprint: row.fingerprint,
      file: row.file,
      line: row.line,
      title: row.title,
      outcome: row.outcome,
      ...(row.reason ? { reason: row.reason } : {}),
      first_raised_pr: row.first_raised_pr ?? prev?.first_raised_pr ?? null,
      source_pr: row.source_pr,
      source_job_id: row.source_job_id,
      ...(row.html_url ? { url: row.html_url } : prev?.url ? { url: prev.url } : {}),
      ...(prev?.priority ? { priority: prev.priority } : {}),
    });
  }

  return [...byFp.values()];
}
