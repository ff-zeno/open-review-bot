import type { Candidate, CandidateGroup, DiffHunks, EvidenceCheck } from "../lib/types.ts";

const SEV: Record<Candidate["severity"], number> = {
  CRITICAL: 5,
  HIGH: 4,
  MEDIUM: 3,
  LOW: 2,
  NIT: 1,
};

const EV: Record<EvidenceCheck, number> = { ok: 4, moved: 3, absent: 2, failed: 1 };

const STOP: Record<string, true> = {
  a: true,
  an: true,
  the: true,
  and: true,
  or: true,
  but: true,
  nor: true,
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
  via: true,
  into: true,
  over: true,
  after: true,
  before: true,
  is: true,
  are: true,
  was: true,
  were: true,
  be: true,
  been: true,
  being: true,
  this: true,
  that: true,
  these: true,
  those: true,
  it: true,
  its: true,
  their: true,
  not: true,
  no: true,
  do: true,
  does: true,
  did: true,
  when: true,
  while: true,
  than: true,
  then: true,
};

export type LocatedCandidate = {
  candidate: Candidate;
  evidence: EvidenceCheck;
  /** Cited line after the evidence check (moved quotes carry the nearest hit). */
  line: number | null;
};

type BuiltGroup = Omit<CandidateGroup, "id"> & { severity: Candidate["severity"] };

export function groupCandidates(located: LocatedCandidate[], hunks: DiffHunks): CandidateGroup[] {
  const n = located.length;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;

  const find = (i: number): number => {
    let x = i;
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!;
      x = parent[x]!;
    }
    return x;
  };

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (!sameDefect(located[i]!, located[j]!)) continue;
      const pa = find(i);
      const pb = find(j);
      if (pa === pb) continue;
      if (pa < pb) parent[pb] = pa;
      else parent[pa] = pb;
    }
  }

  const buckets = new Map<number, LocatedCandidate[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    const b = buckets.get(r);
    if (b) b.push(located[i]!);
    else buckets.set(r, [located[i]!]);
  }

  const groups: BuiltGroup[] = [];
  for (const members of buckets.values()) groups.push(buildGroup(members, hunks));
  groups.sort(compareGroups);
  return groups.map((g, i) => ({
    id: `G${i + 1}`,
    members: g.members,
    file: g.file,
    line: g.line,
    agreement: g.agreement,
    lanes: g.lanes,
    evidence: g.evidence,
    in_diff: g.in_diff,
  }));
}

function sameDefect(a: LocatedCandidate, b: LocatedCandidate): boolean {
  if (a.candidate.file !== b.candidate.file) return false;
  const la = a.line;
  const lb = b.line;
  if (la == null && lb == null) return jaccard(titleTokens(a.candidate.title), titleTokens(b.candidate.title)) >= 0.4;
  if (la == null || lb == null) return false;
  if (Math.abs(la - lb) > 8) return false;
  if (a.candidate.category === b.candidate.category) return true;
  return jaccard(titleTokens(a.candidate.title), titleTokens(b.candidate.title)) >= 0.25;
}

function buildGroup(members: LocatedCandidate[], hunks: DiffHunks): BuiltGroup {
  const ordered = members.slice().sort(compareRep);
  const rep = ordered[0]!;
  const origins = new Set<string>();
  const lanes: string[] = [];
  const laneSeen: Record<string, true> = {};
  for (const m of ordered) {
    origins.add(m.candidate.origin);
    if (!laneSeen[m.candidate.lane]) {
      laneSeen[m.candidate.lane] = true;
      lanes.push(m.candidate.lane);
    }
  }
  const line = rep.line;
  let inDiff = false;
  if (line != null) {
    const ranges = hunks[rep.candidate.file];
    if (ranges) {
      for (const [start, end] of ranges) {
        if (line >= start && line <= end) {
          inDiff = true;
          break;
        }
      }
    }
  }
  return {
    members: ordered.map(m => m.candidate.id),
    file: rep.candidate.file,
    line,
    agreement: origins.size,
    lanes,
    evidence: rep.evidence,
    in_diff: inDiff,
    severity: rep.candidate.severity,
  };
}

function compareRep(a: LocatedCandidate, b: LocatedCandidate): number {
  const ds = SEV[b.candidate.severity] - SEV[a.candidate.severity];
  if (ds) return ds;
  const de = EV[b.evidence] - EV[a.evidence];
  if (de) return de;
  const dp = b.candidate.problem.length - a.candidate.problem.length;
  if (dp) return dp;
  if (a.candidate.id < b.candidate.id) return -1;
  if (a.candidate.id > b.candidate.id) return 1;
  return 0;
}

function compareGroups(a: BuiltGroup, b: BuiltGroup): number {
  const ds = SEV[b.severity] - SEV[a.severity];
  if (ds) return ds;
  const da = b.agreement - a.agreement;
  if (da) return da;
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  const la = a.line ?? 0;
  const lb = b.line ?? 0;
  if (la !== lb) return la - lb;
  const ma = a.members[0] ?? "";
  const mb = b.members[0] ?? "";
  if (ma !== mb) return ma < mb ? -1 : 1;
  return 0;
}

function titleTokens(title: string): Set<string> {
  const out = new Set<string>();
  const norm = title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!norm) return out;
  for (const t of norm.split(" ")) {
    if (t && !STOP[t]) out.add(t);
  }
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}
