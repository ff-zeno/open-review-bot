import type { EvidenceCheck, Priority, Category, Effort } from "../lib/types.ts";

/** One root-cause group after the consolidate worker. Member ids are candidate ids from the ConsolidatedReport. */
export interface MergedGroup {
  id: string; // "M1", "M2", ... in output order
  /** Script group ids folded into this one (at least one). */
  from: string[];
  /** Candidate ids; the first is the representative. Every candidate id appears in exactly one group. */
  members: string[];
  /** One sentence naming the shared root cause. */
  root_cause: string;
  /** Where members agree (same defect, same fix), or "" for a single member. */
  agreement: string;
  /** Where members disagree (severity, mechanism, scope), or "" when none. */
  disagreement: string;
}

export interface MergeResult {
  schema_version: 1;
  job_id: string;
  model: string | null;
  groups: MergedGroup[];
}

export type VerdictKind = "upheld" | "refuted" | "inconclusive";
export interface CandidateVerdict {
  verdict: VerdictKind;
  reason: string;
  /** Verifier P(finding is real), 0–1, when supplied. */
  p_real?: number;
}

/** Verifier verdicts keyed by candidate id. Candidates absent from the map were not verified. */
export type VerdictMap = Map<string, CandidateVerdict>;

export interface OrchestratorMember {
  id: string;
  lane: string;
  origin: string;
  severity: string;
  confidence: string;
  title: string;
  verdict: VerdictKind | "not_run";
  verdict_reason?: string;
  p_real?: number;
}

export interface OrchestratorItem {
  id: string; // merged group id
  file: string;
  line: number | null;
  category: Category;
  in_diff: boolean;
  evidence_check: EvidenceCheck;
  /** Distinct origins (models or static rules) among members. */
  agreement_count: number;
  root_cause: string;
  agreement?: string;
  disagreement?: string;
  /** Representative's problem, evidence quote and proposed fix. */
  problem: string;
  evidence: string;
  fix: string;
  members: OrchestratorMember[];
  verdicts: { upheld: number; refuted: number; inconclusive: number; not_run: number };
  /** Max member p_real; omitted when no member has one. */
  p_real?: number;
}

export interface RefutedItem {
  id: string;
  file: string;
  line: number | null;
  title: string;
  /** One line: the verifier's counter-evidence. */
  refutation: string;
}

export interface OrchestratorInput {
  job_id: string;
  head_sha: string;
  pr?: string;
  lanes: { id: string; status: string; findings: number; reason?: string }[];
  items: OrchestratorItem[];
  refuted: RefutedItem[];
  /** Static rule ids that contributed, with hit counts. */
  static_sources: { rule: string; hits: number }[];
}

/** What the orchestrator model returns; assembly turns it into review.json. */
export interface OrchestratorDecision {
  walkthrough: string[];
  keep: {
    item: string;
    priority: Priority;
    category: Category;
    effort?: Effort;
    /** Set by parseDecision when the model category was not in the schema enum; assembleReview substitutes. */
    category_invalid?: string;
    sub_label?: string;
    title: string;
    body: string;
    fix: string;
    agent_prompt: string;
  }[];
  reject: { item: string; reason: string }[];
  notes?: string[];
}
