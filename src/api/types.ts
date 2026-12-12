import type { Category, Effort, Priority, Review, ReviewFinding } from "../lib/types.ts";
import type { ProviderCostSummary } from "../metrics/provider-costs.ts";

export type ReviewKind = "pre_pr" | "pull_request";
export type ReviewState = "queued" | "preparing" | "reviewing" | "completed" | "failed" | "skipped" | "unavailable";
export const REVIEW_STATES: readonly ReviewState[] = ["queued", "preparing", "reviewing", "completed", "failed", "skipped", "unavailable"];

/** Computed on completed API results; not stored in SQLite. */
export type ReportFindingRow = {
  id: string;
  priority: Priority;
  minor: boolean;
  title: string;
  file: string;
  line: number | null;
  category: Category;
  effort: Effort | null;
  verifier: ReviewFinding["verifier"] | null;
};
export type ReportAnnotation = {
  url: string;
  counts: { P0: number; P1: number; P2: number; P3: number };
  needs_attention: ReportFindingRow[];
  findings: ReportFindingRow[];
};

/** Durable evidence envelope; `report` is annotated on the way out of the API. */
export type ReviewResult = { schema_version: 1; review: Review; summary_markdown: string; completed_at: string; report?: ReportAnnotation };

/** `GET /v1/reviews/{job_id}`; exactly the contract shape. */
export type ReviewStatus = {
  schema_version: 1;
  job_id: string;
  kind: ReviewKind;
  repository: string;
  pull_request: number | null;
  head_sha: string;
  base_sha: string | null;
  merge_base_sha: string | null;
  state: ReviewState;
  reason: string | null;
  stage: string | null;
  created_at: string;
  updated_at: string;
  requested_by: string | null;
  title: string | null;
  result: ReviewResult | null;
  /** Retained usage accounting; estimates are not reconciled invoices. Null when no evidence was recorded. */
  costs?: ProviderCostSummary | null;
};

export type SubmitInput = { repository: string; head_sha: string; base_sha: string; base_ref: string; title: string | null; requested_by?: string | null; force?: boolean };
export type SubmitOutcome =
  | { kind: "accepted"; status: ReviewStatus; created: boolean }
  | { kind: "unavailable" }
  | { kind: "unprocessable"; reason: string }
  | { kind: "busy"; status: 429 | 503 };

export type RefsInput = { repository: string; head_ref: string; base_ref: string };
export type RefsOutcome =
  | { kind: "resolved"; repository: string; head_sha: string; base_sha: string; base_ref: string; head_subject?: string }
  | { kind: "unavailable" }
  | { kind: "unprocessable"; reason: string };
