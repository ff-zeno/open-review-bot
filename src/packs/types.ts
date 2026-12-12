import type { ChangedRanges, RelatedMap, RelatedOptions } from "../context/types.ts";
import type { Candidate, PackName, RepoConfig } from "../lib/types.ts";

export type { PackName };

export const PACK_NAMES: readonly PackName[] = ["go", "react-ts"];

export interface StaticCheckOpts {
  root: string;
  repo?: RepoConfig;
  headDir: string;
  baseDir: string | null;
  diffPatch: string;
  toolsBin: string;
  baseSha?: string | null;
  cacheDir?: string;
  timeoutSec?: number;
  signal?: AbortSignal;
  log?: (msg: string) => void;
}

export interface StaticCheckResult {
  candidates: Candidate[];
  timings: Record<string, number>;
  errors: string[];
}

/** Compact, human-readable predicates supplied to the triage model. */
export interface LaneMetadata {
  lane: string;
  checks: string;
  relevant_when: string;
}

export interface StackPack {
  name: PackName;
  generatedGlobs: readonly string[];
  defaultLanes: readonly string[];
  clusterKey(path: string): string;
  relatedContext(treeDir: string, changed: ChangedRanges[], opts: RelatedOptions): Promise<RelatedMap>;
  verifyFilter(path: string): boolean;
  expandPath(path: string): boolean;
  staticChecks(opts: StaticCheckOpts): Promise<StaticCheckResult>;
}
