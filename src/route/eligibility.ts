import type { LaneConfig, RepoConfig } from "../lib/types.ts";
import { matchesAny, normalizeRepoPath } from "../prepare/match.ts";

const LOCKFILE_RE =
  /(^|\/)(?:bun\.lockb?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.sum|Cargo\.lock|composer\.lock|poetry\.lock)$/;

export type EligibilityRepo = Pick<RepoConfig, "lanes"> | { lanes?: RepoConfig["lanes"] } | null;

export function isLockfilePath(path: string): boolean {
  return LOCKFILE_RE.test(normalizeRepoPath(path));
}

/** Sorted eligibility signature; empty set is `none`. */
export function eligibilitySignature(lanes: Iterable<string>): string {
  const sorted = [...lanes].sort();
  return sorted.length === 0 ? "none" : sorted.join("+");
}

/**
 * Lanes a file may enter. No repo config → every pack lane.
 * Generated, lockfile, and route skip_globs files are eligible for nothing.
 */
export function laneEligibility(
  path: string,
  opts: {
    repo?: EligibilityRepo;
    packLanes: readonly string[];
    generatedGlobs?: readonly string[];
    skipGlobs?: readonly string[];
  },
): Set<string> {
  const p = normalizeRepoPath(path);
  if (isLockfilePath(p)) return new Set();
  if (matchesAny(p, opts.generatedGlobs ?? [])) return new Set();
  if (matchesAny(p, opts.skipGlobs ?? [])) return new Set();
  const configured = opts.repo?.lanes;
  if (configured == null) return new Set(opts.packLanes);
  const out = new Set<string>();
  for (const [lane, cfg] of Object.entries(configured) as [string, LaneConfig][]) {
    if (matchesAny(p, cfg.triggers) && !matchesAny(p, cfg.exclude ?? [])) out.add(lane);
  }
  return out;
}
