import type { Candidate, CandidateGroup } from "../lib/types.ts";
import {
  LOW_NIT_MIN_MODELS,
  MEMORY_LINE_WINDOW,
  MEMORY_TITLE_JACCARD,
  bestPriorMatch,
  dropReasonForSkip,
  findingFingerprint,
  type MemorySkip,
  type PriorFinding,
  type VerifyMemoryConfig,
} from "../memory/index.ts";

const SEV: Record<string, number> = { CRITICAL: 5, HIGH: 4, MEDIUM: 3, LOW: 2, NIT: 1 };

export interface VerifySelectResult {
  /** Representatives actually sent to the verifier. */
  toVerify: Candidate[];
  /** Other group members → representative id; copy the representative's verdict. */
  copies: Map<string, string>;
  skips: MemorySkip[];
}

function distinctModels(members: Candidate[]): number {
  const models = new Set<string>();
  for (const m of members) {
    if (m.source === "lane") models.add(m.origin);
  }
  return models.size;
}

function maxSeverity(members: Candidate[]): string {
  let best = members[0]?.severity ?? "LOW";
  let rank = SEV[best] ?? 0;
  for (const m of members) {
    const r = SEV[m.severity] ?? 0;
    if (r > rank) {
      best = m.severity;
      rank = r;
    }
  }
  return best;
}

function skipMembers(
  members: Candidate[],
  reason: MemorySkip["reason"],
  extra: Partial<Pick<MemorySkip, "detail" | "fingerprint" | "first_raised_pr" | "url">>,
): MemorySkip[] {
  return members.map(c => ({
    candidate_id: c.id,
    reason,
    file: c.file,
    line: c.line,
    title: c.title,
    severity: c.severity,
    lane: c.lane,
    ...extra,
  }));
}

/**
 * Pick one representative per duplicate group, drop single-model LOW/NIT, and
 * apply finding memory. When `groups` is omitted, each candidate is its own
 * group and the LOW/NIT model filter is not applied (ordinary verify path).
 */
export function selectVerifyTargets(
  candidates: Candidate[],
  opts?: {
    groups?: CandidateGroup[];
    prior?: readonly PriorFinding[];
    config?: VerifyMemoryConfig;
    /** When true, apply the LOW/NIT model filter even without groups. */
    leanLowNit?: boolean;
  },
): VerifySelectResult {
  const byId = new Map(candidates.map(c => [c.id, c]));
  const lineWindow = opts?.config?.memory_line_window ?? MEMORY_LINE_WINDOW;
  const titleJaccard = opts?.config?.memory_title_jaccard ?? MEMORY_TITLE_JACCARD;
  const minModels = opts?.config?.low_nit_min_models ?? LOW_NIT_MIN_MODELS;
  const prior = opts?.prior ?? [];
  const matchOpts = { lineWindow, titleJaccard };
  const leanLowNit = opts?.leanLowNit === true || opts?.groups != null;

  const groups: { members: Candidate[] }[] = [];
  if (opts?.groups && opts.groups.length > 0) {
    const seen = new Set<string>();
    for (const g of opts.groups) {
      const members: Candidate[] = [];
      for (const id of g.members) {
        const c = byId.get(id);
        if (!c) continue;
        members.push(c);
        seen.add(id);
      }
      if (members.length) groups.push({ members });
    }
    for (const c of candidates) {
      if (!seen.has(c.id)) groups.push({ members: [c] });
    }
  } else {
    for (const c of candidates) groups.push({ members: [c] });
  }

  const toVerify: Candidate[] = [];
  const copies = new Map<string, string>();
  const skips: MemorySkip[] = [];

  for (const g of groups) {
    const members = g.members;
    const rep = members[0]!;
    const fp = findingFingerprint(rep.file, rep.line, rep.title);
    const hit = prior.length > 0 ? bestPriorMatch({ ...rep, fingerprint: fp }, prior, matchOpts) : undefined;

    if (hit?.outcome === "wontfix") {
      skips.push(...skipMembers(members, "wontfix", {
        detail: hit.reason,
        fingerprint: hit.fingerprint,
        first_raised_pr: hit.first_raised_pr,
        url: hit.url,
      }));
      continue;
    }
    if (hit?.outcome === "refuted") {
      skips.push(...skipMembers(members, "refuted_before", {
        fingerprint: hit.fingerprint,
        first_raised_pr: hit.first_raised_pr,
        url: hit.url,
      }));
      continue;
    }
    if (hit?.outcome === "posted") {
      skips.push(...skipMembers(members, "still_open", {
        fingerprint: hit.fingerprint,
        first_raised_pr: hit.first_raised_pr,
        url: hit.url,
      }));
      continue;
    }

    const sev = maxSeverity(members);
    if (leanLowNit && (sev === "LOW" || sev === "NIT") && distinctModels(members) < minModels) {
      skips.push(...skipMembers(members, "single_model_low", { fingerprint: fp }));
      continue;
    }

    toVerify.push(rep);
    for (const m of members) {
      if (m.id !== rep.id) copies.set(m.id, rep.id);
    }
  }

  return { toVerify, copies, skips };
}

export function copyVerdicts<T extends { finding_id: string }>(verdicts: T[], copies: Map<string, string>): T[] {
  if (copies.size === 0) return verdicts;
  const byId = new Map(verdicts.map(v => [v.finding_id, v]));
  const extra: T[] = [];
  for (const [member, rep] of copies) {
    const v = byId.get(rep);
    if (!v) continue;
    extra.push({ ...v, finding_id: member });
  }
  return extra.length ? [...verdicts, ...extra] : verdicts;
}

export { dropReasonForSkip };
