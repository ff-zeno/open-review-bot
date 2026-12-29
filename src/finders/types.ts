import type { CompressedDiff } from "../compress/types.ts";
import type { RelatedMap } from "../context/types.ts";
import type { Candidate, LaneFinding, LaneResult, RepoConfig } from "../lib/types.ts";
import type { StackPack } from "../packs/types.ts";
import type { RoutePlan } from "../route/types.ts";

export const DEFAULT_CLUSTER_BUDGET = 40_000;
export const DEFAULT_PACKET_BUDGET = 60_000;
export const DEFAULT_DEEPSEEK_TOKEN_BUDGET = 25_000;
export const DEFAULT_LARGE_RELMAP_FRACTION = 0.3;
export const DEFAULT_LARGE_PACKET_THRESHOLD = 8;
export const DEFAULT_FRONTIER_PACKET_CAP = 4;
export const DEFAULT_PREPARE_TIMEOUT_MIN = 120;
export const DEFAULT_COST_CEILING_USD = 25;
/** Finder calls in flight per model id or provider family (`concurrencyLimit`). Anthropic: one org-wide limit. */
export const DEFAULT_PROVIDER_CONCURRENCY: Record<string, number> = {
  anthropic: 16,
  "refuseless/deepseek-v4.1-flash-fast": 6,
  "refuseless/glm-5.3-flash-abliterated": 6,
  "refuseless-flux/deepseek-v4.1-flash-fast": 6,
  "refuseless-flux/glm-5.3-flash-abliterated": 6,
  "refuseless/deepseek-v4.1-flash-1214": 6,
  "refuseless-flux/deepseek-v4.1-flash-1214": 6,
  refuseless: 8,
  openscale: 8,
  deepinfra: 8,
};
export const DEFAULT_TIMEOUT_OVERRIDES: Record<string, number> = {};
export const DEFAULT_NON_SERVICE_DIRS = [".github", "scripts", "docs"];
export const MAX_FINDINGS_PER_PASS = 12;
/** Data files with more than this many changed lines are trimmed in clusterPayload. */
export const DATA_FILE_TRIM_THRESHOLD = 80;
/** Changed +/- lines kept from a trimmed data file. */
export const DATA_FILE_KEEP_CHANGED_LINES = 80;

export type EnsembleKind = "standard" | "large";

export interface StaticHint {
  file: string;
  line: number | null;
  title: string;
  origin: string;
  evidence: string;
}

export interface ClusterPayload {
  id: string;
  files: string[];
  lanes: string[];
  /** Per-file eligibility union; used by light shapes and data-file trimming. */
  eligible?: string[];
  tags: string[];
  tokens: number;
  compressed: CompressedDiff;
  relmap: RelatedMap;
  hints: StaticHint[];
}

export interface Packet {
  id: string;
  clusters: ClusterPayload[];
  tokens: number;
  lanes: string[];
  /** Static checks that did not run, so finders do not assume those tools caught defects. */
  staticErrors?: string[];
}

/** One lane focus × one packet, only for lanes the router kept on clusters in that packet. */
export interface FinderPass {
  packet_id: string;
  lane: string;
  cluster_ids: string[];
}

export interface BuildPacketsOpts {
  diff: string;
  headTree?: string;
  plan?: RoutePlan;
  relmap?: RelatedMap;
  staticCandidates?: Candidate[];
  staticErrors?: readonly string[];
  clusterBudget?: number;
  packetBudget?: number;
  lanes?: string[];
  maxBytesPerFile?: number;
  pack?: StackPack;
  repo?: Pick<RepoConfig, "name" | "pack"> & { lanes?: RepoConfig["lanes"] };
  root?: string;
  ensemble?: EnsembleKind;
  /** Cap relmap to this fraction of the cluster budget (large PRs). */
  relmapFraction?: number;
  /** Top-level dirs that are not services; bundled together for large packing. */
  nonServiceDirs?: readonly string[];
  /** When set, local lanes pack this uncovered diff into `*-local` packets; cross-cutting lanes keep the full diff. */
  localLaneDiff?: string;
}

export interface BuildPacketsResult {
  packets: Packet[];
  passes: FinderPass[];
  plan: RoutePlan;
}

export interface ParsedFinder {
  result: LaneResult;
  clipped: number;
  dropped: number;
}

export type { Candidate, LaneFinding, LaneResult };
