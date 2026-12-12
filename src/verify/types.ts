export type VerifierVerdict = "upheld" | "refuted" | "inconclusive";
export interface VerifierVerdictInput {
  finding_id: string;
  verdict: VerifierVerdict;
  reason: string;
}
export type VerifierOutcome = VerifierVerdict;

/** Judge-only fields that must never appear on verifier inputs. */
export const JUDGE_FIELDS = ["verdict", "judge_note", "matched_issues", "checked"] as const;

export interface VerifierFindingInput {
  finding_id: string;
  title: string;
  problem: string;
  evidence: string;
  file: string;
  line: number | null;
  severity: string;
  category: string;
  /** Numbered excerpt from the head tree around the cited line. */
  code_window: string;
  /** Callers/callees snippets from relatedCode; omitted when none. */
  related?: string;
  /** Set when the head file could not be read or the path was unsafe. */
  code_error?: string;
}

export interface VerifierBatch {
  index: number;
  items: VerifierFindingInput[];
}

export interface PrepareResult {
  batches: VerifierBatch[];
  finding_ids: string[];
}

export interface ParsedVerdict extends VerifierVerdictInput {
  counter_evidence?: string;
  /** Probability the finding is real in [0, 1]. */
  p_real?: number;
  /** Provider/model that produced this standing verdict. */
  model?: string;
}
