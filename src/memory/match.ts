import { MEMORY_LINE_WINDOW, MEMORY_TITLE_JACCARD, type PriorFinding } from "./types.ts";

const STOP: Record<string, true> = {
  a: true,
  an: true,
  the: true,
  and: true,
  or: true,
  to: true,
  of: true,
  in: true,
  on: true,
  for: true,
  from: true,
  by: true,
  at: true,
  as: true,
  with: true,
  is: true,
  are: true,
  was: true,
  were: true,
  be: true,
  this: true,
  that: true,
  it: true,
  its: true,
  not: true,
  no: true,
};

export function titleTokens(title: string): Set<string> {
  const out = new Set<string>();
  const norm = title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!norm) return out;
  for (const t of norm.split(" ")) {
    if (t && !STOP[t]) out.add(t);
  }
  return out;
}

/** Token Jaccard; empty vs empty is 0 so blank titles never match by title alone. */
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export function similarTitle(a: string, b: string, threshold = MEMORY_TITLE_JACCARD): boolean {
  return jaccard(titleTokens(a), titleTokens(b)) >= threshold;
}

export function sameLocation(
  fileA: string,
  lineA: number | null,
  fileB: string,
  lineB: number | null,
  lineWindow = MEMORY_LINE_WINDOW,
): boolean {
  if (fileA !== fileB) return false;
  if (lineA == null && lineB == null) return true;
  if (lineA == null || lineB == null) return false;
  return Math.abs(lineA - lineB) <= lineWindow;
}

/** Same file, within `lineWindow` lines, similar title (token Jaccard >= threshold). */
export function matchesPrior(
  current: { file: string; line: number | null; title: string; fingerprint?: string },
  prior: PriorFinding,
  opts?: { lineWindow?: number; titleJaccard?: number },
): boolean {
  if (current.fingerprint && current.fingerprint === prior.fingerprint) return true;
  if (!sameLocation(current.file, current.line, prior.file, prior.line, opts?.lineWindow ?? MEMORY_LINE_WINDOW)) {
    return false;
  }
  return similarTitle(current.title, prior.title, opts?.titleJaccard ?? MEMORY_TITLE_JACCARD);
}

const OUTCOME_RANK: Record<PriorFinding["outcome"], number> = {
  wontfix: 4,
  refuted: 3,
  posted: 2,
  fixed: 1,
};

/** Highest-precedence matching prior (won't-fix > refuted > posted > fixed). */
export function bestPriorMatch(
  current: { file: string; line: number | null; title: string; fingerprint?: string },
  priors: readonly PriorFinding[],
  opts?: { lineWindow?: number; titleJaccard?: number },
): PriorFinding | undefined {
  let best: PriorFinding | undefined;
  for (const prior of priors) {
    if (!matchesPrior(current, prior, opts)) continue;
    if (!best || OUTCOME_RANK[prior.outcome] > OUTCOME_RANK[best.outcome]) best = prior;
  }
  return best;
}
