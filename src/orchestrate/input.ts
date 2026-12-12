import type { Candidate, ConsolidatedReport } from "../lib/types.ts";
import type { MergeResult, OrchestratorInput, OrchestratorItem, OrchestratorMember, VerdictMap } from "./types.ts";

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

export interface InputOptions {
  pr?: string;
  /** Character caps per field; defaults keep a 70-group PR near 25K tokens. */
  problemChars?: number;
  evidenceChars?: number;
  fixChars?: number;
  refutationChars?: number;
}

/**
 * One JSON document for the orchestrator. Every merged group lands in exactly one of `items` or `refuted`:
 * a group goes to `refuted` only when at least one member was refuted and no member is upheld, inconclusive or unverified.
 */
export function buildOrchestratorInput(
  report: ConsolidatedReport,
  merged: MergeResult,
  verdicts: VerdictMap,
  opts: InputOptions = {},
): OrchestratorInput {
  const byId = new Map(report.candidates.map(c => [c.id, c]));
  const scriptGroup = new Map(report.groups.flatMap(g => g.members.map(id => [id, g] as const)));
  const items: OrchestratorItem[] = [];
  const refuted: OrchestratorInput["refuted"] = [];

  for (const g of merged.groups) {
    const cands = g.members.map(id => {
      const c = byId.get(id);
      if (!c) throw new Error(`merged group ${g.id} names unknown candidate ${id}`);
      return c;
    });
    const rep = cands[0];
    if (!rep) throw new Error(`merged group ${g.id} has no members`);
    const sg = scriptGroup.get(rep.id);
    if (!sg) throw new Error(`candidate ${rep.id} is in no script group`);
    const counts = { upheld: 0, refuted: 0, inconclusive: 0, not_run: 0 };
    const members: OrchestratorMember[] = cands.map((c: Candidate) => {
      const v = verdicts.get(c.id);
      counts[v ? v.verdict : "not_run"]++;
      const m: OrchestratorMember = {
        id: c.id,
        lane: c.lane,
        origin: c.origin,
        severity: c.severity,
        confidence: c.confidence,
        title: clip(c.title, 160),
        verdict: v ? v.verdict : "not_run",
      };
      if (v && v.verdict !== "upheld" && v.reason) m.verdict_reason = clip(oneLine(v.reason), 240);
      if (v && v.p_real !== undefined) m.p_real = v.p_real;
      return m;
    });

    if (counts.refuted > 0 && counts.refuted === cands.length) {
      const reason = verdicts.get(rep.id)?.reason ?? "";
      refuted.push({ id: g.id, file: sg.file, line: sg.line, title: clip(rep.title, 160), refutation: clip(oneLine(reason), opts.refutationChars ?? 240) });
      continue;
    }

    const origins = new Set(cands.map(c => c.origin));
    const item: OrchestratorItem = {
      id: g.id,
      file: sg.file,
      line: sg.line,
      category: rep.category,
      in_diff: sg.in_diff,
      evidence_check: sg.evidence,
      agreement_count: origins.size,
      root_cause: g.root_cause || rep.title,
      problem: clip(oneLine(rep.problem), opts.problemChars ?? 600),
      evidence: clip(rep.evidence, opts.evidenceChars ?? 300),
      fix: clip(oneLine(rep.fix), opts.fixChars ?? 240),
      members,
      verdicts: counts,
    };
    const pMax = Math.max(...members.map(m => m.p_real).filter((p): p is number => p !== undefined));
    if (Number.isFinite(pMax)) item.p_real = pMax;
    if (g.agreement) item.agreement = g.agreement;
    if (g.disagreement) item.disagreement = g.disagreement;
    items.push(item);
  }

  const ruleHits = new Map<string, number>();
  for (const c of report.candidates) {
    if (c.source === "static") ruleHits.set(c.origin, (ruleHits.get(c.origin) ?? 0) + 1);
  }

  items.sort((a, b) => (b.p_real ?? -1) - (a.p_real ?? -1));
  const doc: OrchestratorInput = {
    job_id: report.job_id,
    head_sha: report.head_sha,
    lanes: report.lanes.map(l => ({ id: l.id, status: l.status, findings: l.findings, ...(l.reason ? { reason: l.reason } : {}) })),
    items,
    refuted,
    static_sources: [...ruleHits].map(([rule, hits]) => ({ rule, hits })).sort((a, b) => b.hits - a.hits),
  };
  if (opts.pr) doc.pr = opts.pr;
  return doc;
}

/** Rough token count (4 chars per token) of the serialized document. */
export function estimateTokens(doc: unknown): number {
  return Math.ceil(JSON.stringify(doc).length / 4);
}
