import type { Database } from "bun:sqlite";
import { fingerprint } from "../post/fingerprint.ts";
import { collectPriorFindings } from "./collect.ts";

export type WontfixResult =
  | { ok: true; fingerprint: string; file: string; line: number | null; title: string }
  | { ok: false; error: string };

/**
 * Record a won't-fix reason for a finding fingerprint on a repo/PR.
 * Looks up file/title/line from earlier completed reviews of that PR.
 */
export function recordWontfix(
  db: Database,
  opts: { repo: string; pr: number; fingerprint: string; reason: string; now?: Date },
): WontfixResult {
  const repo = opts.repo.trim();
  const fp = opts.fingerprint.trim().toLowerCase();
  const reason = opts.reason.trim();
  if (!repo) return { ok: false, error: "repo is required" };
  if (!Number.isInteger(opts.pr) || opts.pr < 1) return { ok: false, error: "pr must be a positive integer" };
  if (!/^[0-9a-f]{12}$/.test(fp)) return { ok: false, error: "fingerprint must be 12 lowercase hex characters" };
  if (!reason) return { ok: false, error: "reason is required" };

  const priors = collectPriorFindings(db, { repo, prs: [opts.pr] });
  const hit = priors.find(p => p.fingerprint === fp);
  if (!hit) return { ok: false, error: `no finding ${fp} for ${repo}#${opts.pr}` };

  const at = (opts.now ?? new Date()).toISOString();
  db.run(
    `INSERT INTO finding_memory (
       repo, fingerprint, file, line, title, outcome, reason,
       first_raised_pr, source_pr, source_job_id, html_url, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'wontfix', ?, ?, ?, ?, ?, ?)
     ON CONFLICT(repo, fingerprint) DO UPDATE SET
       file = excluded.file,
       line = excluded.line,
       title = excluded.title,
       outcome = 'wontfix',
       reason = excluded.reason,
       first_raised_pr = COALESCE(finding_memory.first_raised_pr, excluded.first_raised_pr),
       source_pr = excluded.source_pr,
       source_job_id = excluded.source_job_id,
       html_url = excluded.html_url,
       updated_at = excluded.updated_at`,
    [
      repo,
      fp,
      hit.file,
      hit.line,
      hit.title,
      reason,
      hit.first_raised_pr,
      opts.pr,
      hit.source_job_id,
      hit.url ?? null,
      at,
    ],
  );
  return { ok: true, fingerprint: fp, file: hit.file, line: hit.line, title: hit.title };
}

export function findingFingerprint(file: string, line: number | null, title: string): string {
  return fingerprint(file, line, title);
}
