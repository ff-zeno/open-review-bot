import type { Candidate, ConsolidatedReport } from "../lib/types.ts";
import type { MergedGroup, MergeResult } from "./types.ts";

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** Compact worker input: script groups with each member's claim. */
export function buildMergeInput(report: ConsolidatedReport) {
  const byId = new Map(report.candidates.map(c => [c.id, c]));
  return {
    job_id: report.job_id,
    groups: report.groups.map(g => ({
      group: g.id,
      file: g.file,
      line: g.line,
      members: g.members.map(id => {
        const c = byId.get(id);
        if (!c) throw new Error(`group ${g.id} names unknown candidate ${id}`);
        return { id, lane: c.lane, origin: c.origin, severity: c.severity, line: c.line, title: c.title, problem: clip(c.problem, 400) };
      }),
    })),
  };
}

/** Identity merge: one merged group per script group. Used when the worker is skipped. */
export function identityMerge(report: ConsolidatedReport): MergeResult {
  const titles = new Map(report.candidates.map(c => [c.id, c.title]));
  return {
    schema_version: 1,
    job_id: report.job_id,
    model: null,
    groups: report.groups.map((g, i) => ({
      id: `M${i + 1}`,
      from: [g.id],
      members: [...g.members],
      root_cause: titles.get(g.members[0] ?? "") ?? "",
      agreement: "",
      disagreement: "",
    })),
  };
}

/**
 * Split the report into worker-sized chunks of whole script groups. Groups are ordered by file path so
 * one directory's findings (the usual scope of a shared root cause) land in the same chunk. One call over
 * ~1000 candidates silently loses ids; a chunk of `maxCandidates` stays within what the worker tracks.
 */
export function chunkReport(report: ConsolidatedReport, maxCandidates = 120): ConsolidatedReport[] {
  const byId = new Map(report.candidates.map(c => [c.id, c]));
  const sorted = [...report.groups].sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
  const chunks: (typeof report.groups)[] = [];
  let cur: typeof report.groups = [];
  let n = 0;
  for (const g of sorted) {
    if (n > 0 && n + g.members.length > maxCandidates) {
      chunks.push(cur);
      cur = [];
      n = 0;
    }
    cur.push(g);
    n += g.members.length;
  }
  if (cur.length) chunks.push(cur);
  return chunks.map(groups => ({
    ...report,
    groups,
    candidates: groups.flatMap(g => g.members.map(id => byId.get(id)).filter((c): c is Candidate => c != null)),
  }));
}

/** Concatenate per-chunk merges, renumber M ids in order, and re-check the partition over the whole report. */
export function combineMerges(report: ConsolidatedReport, parts: MergeResult[], model: string | null): MergeResult {
  const groups = parts.flatMap(p => p.groups).map((g, i) => ({ ...g, id: `M${i + 1}` }));
  assertIdPartition(report, groups);
  return { schema_version: 1, job_id: report.job_id, model, groups };
}

/**
 * Throws unless every candidate id appears in exactly one group and no group names an unknown id.
 * The consolidate worker may regroup but must never drop or duplicate a finding.
 */
export function assertIdPartition(report: ConsolidatedReport, groups: { members: string[] }[]): void {
  const known = new Set(report.candidates.map(c => c.id));
  const seen = new Map<string, number>();
  const unknown: string[] = [];
  for (const g of groups) {
    for (const id of g.members) {
      if (!known.has(id)) unknown.push(id);
      seen.set(id, (seen.get(id) ?? 0) + 1);
    }
  }
  const missing = [...known].filter(id => !seen.has(id));
  const dup = [...seen].filter(([, n]) => n > 1).map(([id]) => id);
  const empty = groups.filter(g => g.members.length === 0).length;
  const problems: string[] = [];
  if (missing.length) problems.push(`missing ${missing.length}: ${missing.join(", ")}`);
  if (dup.length) problems.push(`duplicated ${dup.length}: ${dup.join(", ")}`);
  if (unknown.length) problems.push(`unknown ${unknown.length}: ${unknown.join(", ")}`);
  if (empty) problems.push(`${empty} empty group(s)`);
  if (problems.length) throw new Error(`consolidate worker broke id preservation: ${problems.join("; ")}`);
}

/**
 * Parse the worker's JSON ({groups:[{members, root_cause, agreement, disagreement}]}) into a full partition.
 * The worker lists only groups that differ from the script grouping; a candidate it does not name stays with
 * the rest of its script group, so an omission can never lose a finding. Repeated, invented or empty
 * memberships still reject the output. Groups come out in script-group order of their first appearance.
 */
export function parseMergeOutput(report: ConsolidatedReport, raw: unknown, model: string | null): MergeResult {
  if (raw == null || typeof raw !== "object" || !("groups" in raw) || !Array.isArray(raw.groups)) {
    throw new Error("consolidate worker output must be an object with a groups array");
  }
  const parsed = raw.groups.map((r: unknown, i: number) => {
    if (r == null || typeof r !== "object" || !("members" in r) || !Array.isArray(r.members)) {
      throw new Error(`consolidate worker group ${i}: members must be a string array`);
    }
    const members: unknown[] = r.members;
    if (!members.every(m => typeof m === "string")) throw new Error(`consolidate worker group ${i}: members must be a string array`);
    const fields: Record<string, unknown> = { ...r };
    const text = (k: string) => (typeof fields[k] === "string" ? (fields[k] as string) : "");
    return { members: members as string[], root_cause: text("root_cause"), agreement: text("agreement"), disagreement: text("disagreement") };
  });

  const workerGroupOf = new Map<string, number>();
  for (const [i, p] of parsed.entries()) for (const id of p.members) if (!workerGroupOf.has(id)) workerGroupOf.set(id, i);
  const titles = new Map(report.candidates.map(c => [c.id, c.title]));
  const ordered: Omit<MergedGroup, "id" | "from">[] = [];
  const emitted = new Set<number>();
  for (const g of report.groups) {
    for (const id of g.members) {
      const w = workerGroupOf.get(id);
      if (w != null && !emitted.has(w)) {
        emitted.add(w);
        ordered.push(parsed[w]!);
      }
    }
    const rest = g.members.filter(id => !workerGroupOf.has(id));
    if (rest.length) ordered.push({ members: rest, root_cause: titles.get(rest[0]!) ?? "", agreement: "", disagreement: "" });
  }
  // Worker groups naming only unknown ids, or none, were never reached above; the partition check reports them.
  for (const [i, p] of parsed.entries()) if (!emitted.has(i)) ordered.push(p);
  assertIdPartition(report, ordered);

  const scriptGroupOf = new Map<string, string>();
  for (const g of report.groups) for (const id of g.members) scriptGroupOf.set(id, g.id);
  const groups: MergedGroup[] = ordered.map((p, i) => ({
    id: `M${i + 1}`,
    from: [...new Set(p.members.map(id => scriptGroupOf.get(id)).filter((x): x is string => x != null))],
    ...p,
  }));
  return { schema_version: 1, job_id: report.job_id, model, groups };
}
