/** Per-repository finding memory (Phase 5 / Z). */

export type MemoryOutcome = "posted" | "refuted" | "fixed" | "wontfix";

/** Token Jaccard threshold for "similar title". Same file + line window also required. */
export const MEMORY_TITLE_JACCARD = 0.4;
/** Match a prior finding in the same file within this many lines. */
export const MEMORY_LINE_WINDOW = 5;
/** LOW/NIT go to verify only when at least this many distinct models raised the group. */
export const LOW_NIT_MIN_MODELS = 2;

export const DROP_SINGLE_MODEL_LOW = "single-model LOW/NIT";
export const DROP_REFUTED_BEFORE = "refuted in an earlier review";
export const DROP_WONTFIX_PREFIX = "won't-fix:";
export const DROP_STILL_OPEN_PREFIX = "still open from an earlier review";

export interface PriorFinding {
  repo: string;
  fingerprint: string;
  file: string;
  line: number | null;
  title: string;
  outcome: MemoryOutcome;
  /** won't-fix reason, or prior drop reason. */
  reason?: string;
  first_raised_pr: number | null;
  source_pr: number | null;
  source_job_id: string;
  url?: string;
  /** Posted findings carry review priority; P3 is a real minor. */
  priority?: "P0" | "P1" | "P2" | "P3";
}

export type MemorySkipReason = "single_model_low" | "refuted_before" | "wontfix" | "still_open";

export interface MemorySkip {
  candidate_id: string;
  reason: MemorySkipReason;
  detail?: string;
  fingerprint?: string;
  first_raised_pr?: number | null;
  url?: string;
  file: string;
  line: number | null;
  title: string;
  severity: string;
  lane: string;
}

export interface OpenMinorFinding {
  fingerprint: string;
  path: string;
  line: number | null;
  title: string;
  first_raised_pr: number | null;
}

export interface VerifyMemoryConfig {
  low_nit_min_models?: number;
  memory_line_window?: number;
  memory_title_jaccard?: number;
}

export function dropWontfixReason(reason: string): string {
  const text = reason.trim() || "unspecified";
  return `${DROP_WONTFIX_PREFIX} ${text}`;
}

export function dropStillOpenReason(pr: number | null, url?: string): string {
  const prPart = pr != null ? ` (#${pr})` : "";
  const urlPart = url ? ` ${url}` : "";
  return `${DROP_STILL_OPEN_PREFIX}${prPart}${urlPart}`;
}

export function parseStillOpenPr(reason: string): number | null {
  const m = /#(\d+)/.exec(reason);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function dropReasonForSkip(skip: MemorySkip): string {
  switch (skip.reason) {
    case "single_model_low":
      return DROP_SINGLE_MODEL_LOW;
    case "refuted_before":
      return DROP_REFUTED_BEFORE;
    case "wontfix":
      return dropWontfixReason(skip.detail ?? "");
    case "still_open":
      return dropStillOpenReason(skip.first_raised_pr ?? null, skip.url);
  }
}
