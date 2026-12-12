import type { RepoConfig } from "../lib/types.ts";
export const RISK_TAGS = [
  "auth",
  "secrets",
  "money",
  "sql",
  "concurrency",
  "external-api",
  "schema-proto",
  "deploy",
  "tests-only",
  "docs-only",
] as const;

export type RiskTag = (typeof RISK_TAGS)[number];

export type DecidedBy = "rules" | "jev" | "openai" | "mercury" | "fallback-all";

export type DecisionClientId = Exclude<DecidedBy, "rules" | "fallback-all">;

export type DecideMode = "none" | "jev" | "openai" | "mercury";

/** Ordered lowest first; the decision APIs return a probability-weighted index over these levels. */
export const CRITICALITY_LEVELS = ["low", "medium", "high", "critical"] as const;

export type CriticalityLevel = (typeof CRITICALITY_LEVELS)[number];

export interface Criticality {
  level: CriticalityLevel;
  /** Probability-weighted level index scaled to 0–1 (0 = low, 1 = critical). */
  p: number;
  confidence?: number;
}

export interface RouteFile {
  path: string;
  added: number;
  removed: number;
  patch?: string;
}

export interface RouteInput {
  files: RouteFile[];
  lanes: string[];
}

export interface SkippedLane {
  lane: string;
  reason: string;
}

export interface RouteCluster {
  id: string;
  files: string[];
  tags: string[];
  lanes: string[];
  /** Union of per-file eligibility; absent when clustering skipped eligibility. */
  eligible?: string[];
  frontier: boolean;
  decided_by: DecidedBy;
  confidence?: number;
  skipped: SkippedLane[];
  /** Present when routed with `criticality: true` and the client answered. */
  criticality?: CriticalityLevel;
  criticality_p?: number;
  criticality_by?: DecisionClientId;
  /**
   * Present when routed with `criticality: true`: run the critical-cluster finder (GPT-6 Astra low).
   * `criticality_p >= criticality_gate[client]`; true when unscored or the client has no gate (fail open).
   */
  critical_finder?: boolean;
}

export interface RoutePlan {
  clusters: RouteCluster[];
}

export interface ClusterDraft {
  id: string;
  files: RouteFile[];
  added: number;
  removed: number;
  eligible?: string[];
}

export interface TagRule {
  name: string;
  match: "all" | "any";
  globs: string[];
  patch_regex: RegExp[];
}

export interface AlwaysLane {
  except_tags: string[];
  except_generated: boolean;
  except_tiny: boolean;
  require_surface: boolean;
}

export interface SurfaceSpec {
  tags: string[];
  globs: string[];
  patch_regex: RegExp[];
}

export interface RouteRules {
  min_confidence: number;
  /** Per decision client: minimum `criticality_p` that sends a cluster to the critical-cluster finder. */
  criticality_gate: Partial<Record<DecisionClientId, number>>;
  skip_globs: string[];
  tiny_change: { max_lines: number; lanes: string[] };
  default_code_lanes: string[];
  frontier_tags: string[];
  tags: TagRule[];
  lane_map: Record<string, string[]>;
  lane_if_any: Record<string, string[]>;
  always: Record<string, AlwaysLane>;
  surface: SurfaceSpec;
}

export interface DecideInput {
  id: string;
  files: { path: string; added: number; removed: number }[];
  patch: string;
  /** Risk tags to ask about; empty skips the tag and frontier questions. */
  tags: readonly string[];
  /** Caller-supplied predicate instructions, keyed by requested tag. */
  predicates?: Record<string, string>;
  criticality?: boolean;
}

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
}

export interface DecideOutput {
  tags: string[];
  frontier: boolean;
  confidence: number;
  usage: TokenUsage;
  criticality?: Criticality;
  /** Raw predicate probabilities, when supplied by the provider. */
  probabilities?: Record<string, number>;
}

export interface DecisionClient {
  id: DecisionClientId;
  decide(input: DecideInput): Promise<DecideOutput>;
}

export interface RouteStats {
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  errors: number;
}

export type RouteFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface RouteOpts {
  rules?: RouteRules;
  rulesPath?: string;
  repo?: Pick<RepoConfig, "name" | "pack"> & { lanes?: RepoConfig["lanes"] };
  root?: string;
  clusterKey?: (path: string) => string;
  decide?: DecideMode;
  client?: DecisionClient;
  minConfidence?: number;
  fetch?: RouteFetch;
  env?: Record<string, string | undefined>;
  patchBudget?: number;
  stats?: RouteStats;
  concurrency?: number;
  /** Score criticality for every cluster (rules-decided ones get a criticality-only call). */
  criticality?: boolean;
}

export const DEFAULT_LANES = [
  "correctness",
  "security",
  "runtime",
  "contracts",
  "sql-data",
  "deploy",
  "hygiene",
  "other-code",
  "tests",
  "docs-kb",
] as const;

export const JEV_USD_PER_INPUT_TOKEN = 0.042 / 1_000_000;
/** gpt-6-luna catalog input price ($/1M) when the Decisions response has no `usage.cost`. */
export const OPENAI_LUNA_USD_PER_INPUT_TOKEN = 0.1 / 1_000_000;
/** Mercury Decide bills input only ($0.02/1M). */
export const MERCURY_USD_PER_INPUT_TOKEN = 0.02 / 1_000_000;
