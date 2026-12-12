import { isAbsolute, join, relative } from "node:path";
import { checkEvidence } from "../consolidate/evidence.ts";
import type { Candidate, ConsolidatedReport, Priority, Category, Effort, Review, ReviewFinding } from "../lib/types.ts";
import {
  DROP_STILL_OPEN_PREFIX,
  dropReasonForSkip,
  findingFingerprint,
  parseStillOpenPr,
  type MemorySkip,
  type OpenMinorFinding,
} from "../memory/index.ts";
import type { MergeResult, OrchestratorDecision, OrchestratorInput } from "./types.ts";
const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

function isMinorSeverity(severity: string): boolean {
  return severity === "LOW" || severity === "NIT";
}

function applyMemorySkips(
  findings: ReviewFinding[],
  dropped: Review["dropped"],
  candidates: Candidate[],
  skips: MemorySkip[] | undefined,
): { findings: ReviewFinding[]; dropped: Review["dropped"]; open_minor_findings: OpenMinorFinding[] } {
  if (skips?.length) {
    const skipKey = (file: string, title: string) => `${file}\0${title}`;
    const skipKeys = new Set(skips.map(s => skipKey(s.file, s.title)));
    findings = findings.filter(f => !skipKeys.has(skipKey(f.file, f.title)));
    const droppedKeys = new Set(dropped.map(d => `${skipKey(d.file, d.title)}\0${d.reason}`));
    for (const s of skips) {
      const reason = dropReasonForSkip(s);
      const key = `${skipKey(s.file, s.title)}\0${reason}`;
      if (droppedKeys.has(key)) continue;
      droppedKeys.add(key);
      dropped.push({ lane: s.lane, file: s.file, line: s.line, title: s.title, reason });
    }
  }
  const open: OpenMinorFinding[] = [];
  const seen = new Set<string>();
  const add = (row: OpenMinorFinding) => {
    if (seen.has(row.fingerprint)) return;
    seen.add(row.fingerprint);
    open.push(row);
  };
  if (skips) {
    for (const s of skips) {
      if (s.reason !== "still_open" || !isMinorSeverity(s.severity)) continue;
      add({
        fingerprint: s.fingerprint ?? findingFingerprint(s.file, s.line, s.title),
        path: s.file,
        line: s.line,
        title: s.title,
        first_raised_pr: s.first_raised_pr ?? null,
      });
    }
  }
  if (open.length === 0) {
    for (const d of dropped) {
      if (!d.reason.startsWith(DROP_STILL_OPEN_PREFIX)) continue;
      const c = candidates.find(x => x.file === d.file && x.title === d.title);
      if (!c || !isMinorSeverity(c.severity)) continue;
      add({
        fingerprint: findingFingerprint(d.file, d.line ?? null, d.title),
        path: d.file,
        line: d.line ?? null,
        title: d.title,
        first_raised_pr: parseStillOpenPr(d.reason),
      });
    }
  }
  return { findings, dropped, open_minor_findings: open };
}
const PRIORITIES: Record<string, Priority> = { P0: "P0", P1: "P1", P2: "P2", P3: "P3" };
const CATEGORIES: Record<string, Category> = {
  security: "security", correctness: "correctness", runtime: "runtime", contracts: "contracts",
  tests: "tests", hygiene: "hygiene", docs: "docs", data: "data", deploy: "deploy",
  performance: "performance", a11y: "a11y", ux: "ux",
};
const EFFORTS: Record<string, Effort> = { quick: "quick", moderate: "moderate", involved: "involved" };


/** Parse the orchestrator's JSON; throws on a wrong shape. Item coverage is checked in assembleReview. */
export function parseDecision(raw: unknown): OrchestratorDecision {
  if (raw == null || typeof raw !== "object") throw new Error("orchestrator output must be a JSON object");
  const o: Record<string, unknown> = { ...raw };
  if (!Array.isArray(o.walkthrough) || !Array.isArray(o.keep) || !Array.isArray(o.reject)) {
    throw new Error("orchestrator output needs walkthrough, keep and reject arrays");
  }
  const str = (r: Record<string, unknown>, k: string) => (typeof r[k] === "string" ? (r[k] as string) : "");
  const keep = o.keep.map((k: unknown, i: number) => {
    const r: Record<string, unknown> = k != null && typeof k === "object" ? { ...k } : {};
    const priority = PRIORITIES[str(r, "priority")];
    if (!priority) throw new Error(`keep[${i}]: priority must be P0-P3`);
    const rawCat = str(r, "category");
    const category = Object.hasOwn(CATEGORIES, rawCat) ? CATEGORIES[rawCat] : undefined;
    const out: OrchestratorDecision["keep"][number] = {
      item: str(r, "item"),
      priority,
      category: category ?? "correctness",
      title: str(r, "title"),
      body: str(r, "body"),
      fix: str(r, "fix"),
      agent_prompt: str(r, "agent_prompt"),
    };
    if (!category) out.category_invalid = rawCat || "(empty)";
    const sub = str(r, "sub_label");
    if (sub) out.sub_label = sub;
    const rawEffort = str(r, "effort");
    if (rawEffort) {
      const effort = EFFORTS[rawEffort];
      if (!effort) throw new Error(`keep[${i}]: effort must be quick, moderate, or involved`);
      out.effort = effort;
    }
    return out;
  });
  const reject = o.reject.map((k: unknown) => {
    const r: Record<string, unknown> = k != null && typeof k === "object" ? { ...k } : {};
    return { item: str(r, "item"), reason: str(r, "reason") };
  });
  return { walkthrough: o.walkthrough.filter((w): w is string => typeof w === "string"), keep, reject };
}

export interface AssembleResult {
  review: Review;
  /** Decision problems: items decided twice, never decided, or unknown. Non-empty means the run failed. */
  errors: string[];
  /** Kept items demoted to dropped because no member quote exists at head. */
  demoted: string[];
  /** Invalid keep.category values substituted from the input item. */
  notes: string[];
}

export interface AssembleOptions {
  /** Skips from finding memory / lean verify; counted in the summary and kept out of new findings. */
  memorySkips?: MemorySkip[];
}

async function repairMemberQuote(
  treeDir: string,
  c: Candidate,
): Promise<{ evidence: string; line: number | null } | null> {
  if (!c.evidence.trim()) return null;
  const p = join(treeDir, c.file);
  const rel = relative(treeDir, p);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  const f = Bun.file(p);
  if (!(await f.exists())) return null;
  const ev = checkEvidence(c, await f.text());
  if (ev.check !== "ok" && ev.check !== "moved") return null;
  return { evidence: ev.evidence ?? c.evidence, line: ev.line };
}

function duplicateTarget(reason: string): string | null {
  const m = /duplicate of (M\d+)/i.exec(reason);
  return m ? `M${m[1]!.slice(1)}` : null;
}

function priorityFromSeverity(s: string): Priority {
  if (s === "CRITICAL" || s === "HIGH") return "P1";
  if (s === "MEDIUM") return "P2";
  return "P3";
}

/**
 * Build review.json from the orchestrator's decisions. File, line, evidence and lanes come from the
 * candidates, never from the model, so the post step's evidence and lane checks see recorded facts.
 * Every merged group must be kept or rejected exactly once; refuted groups the model does not mention stay rejected.
 */
export async function assembleReview(
  report: ConsolidatedReport,
  merged: MergeResult,
  input: OrchestratorInput,
  decision: OrchestratorDecision,
  treeDir: string,
  opts?: AssembleOptions,
): Promise<AssembleResult> {
  const errors: string[] = [];
  const demoted: string[] = [];
  const notes: string[] = [];
  const byId = new Map(report.candidates.map(c => [c.id, c]));
  const groups = new Map(merged.groups.map(g => [g.id, g]));
  const inputItems = new Map(input.items.map(i => [i.id, i]));
  const refuted = new Map(input.refuted.map(r => [r.id, r]));
  const decided = new Map<string, "keep" | "reject">();


  for (const [kind, list] of [["keep", decision.keep], ["reject", decision.reject]] as const) {
    for (const d of list) {
      if (!groups.has(d.item)) errors.push(`${kind}: unknown item '${d.item}'`);
      else if (decided.has(d.item)) errors.push(`item ${d.item} decided twice`);
      else decided.set(d.item, kind);
    }
  }
  for (const id of inputItems.keys()) if (!decided.has(id)) errors.push(`item ${id} has no decision`);

  const findings: ReviewFinding[] = [];
  const dropped: Review["dropped"] = [];
  const dropGroup = (gid: string, reason: string) => {
    for (const id of groups.get(gid)?.members ?? []) {
      const c = byId.get(id);
      if (c) dropped.push({ lane: c.lane, file: c.file, line: c.line, title: c.title, reason: clip(reason, 500) });
    }
  };

  const emitted = new Set<string>();
  const keptIds = new Set<string>();

  const emitKeep = async (k: OrchestratorDecision["keep"][number], demoteOnMiss = true): Promise<"kept" | "demoted" | "skip"> => {
    const g = groups.get(k.item);
    if (!g || emitted.has(k.item)) return "skip";
    const meta = inputItems.get(k.item) ?? refuted.get(k.item);
    const cands = g.members.map(id => byId.get(id)).filter((c): c is Candidate => c != null);
    let quoted: Candidate | undefined;
    let repaired: { evidence: string; line: number | null } | undefined;
    for (const c of cands) {
      const hit = await repairMemberQuote(treeDir, c);
      if (hit) {
        quoted = c;
        repaired = hit;
        break;
      }
    }
    if (!quoted || !repaired || !meta) {
      if (!demoteOnMiss) return "demoted";
      emitted.add(k.item);
      demoted.push(k.item);
      dropGroup(k.item, `kept as ${k.priority} by the orchestrator, but no member's evidence quote exists at head`);
      return "demoted";
    }
    emitted.add(k.item);
    if (k.category_invalid) {
      notes.push(`keep ${k.item}: category '${k.category_invalid}' → '${quoted.category}'`);
    }
    const vs = cands.map(c => input.items.find(i => i.id === k.item)?.members.find(m => m.id === c.id)?.verdict ?? "refuted");
    const f: ReviewFinding = {
      priority: k.priority,
      category: k.category_invalid ? quoted.category : k.category,
      file: quoted.file,
      line: repaired.line,
      title: clip(k.title || quoted.title, 120),
      body: k.body,
      fix: k.fix || quoted.fix,
      evidence: repaired.evidence,
      agent_prompt: k.agent_prompt || quoted.agent_prompt,
      lanes: [...new Set(cands.map(c => c.lane))],
      verifier: vs.includes("upheld") ? "confirmed" : vs.every(v => v === "refuted") ? "refuted" : "not_run",
    };
    if (k.sub_label && /^[a-z0-9][a-z0-9-]*$/.test(k.sub_label)) f.sub_label = k.sub_label;
    if (k.effort) f.effort = k.effort;
    if (f.line != null && f.line < 1) f.line = null;
    findings.push(f);
    keptIds.add(k.item);
    return "kept";
  };

  for (const k of decision.keep) {
    if (decided.get(k.item) !== "keep") continue;
    await emitKeep(k);
  }
  for (const r of decision.reject) {
    if (decided.get(r.item) !== "reject" || emitted.has(r.item)) continue;
    const target = duplicateTarget(r.reason);
    if (target && !keptIds.has(target)) {
      const src = decision.keep.find(k => k.item === target);
      const g = groups.get(r.item);
      const rep = g?.members.map(id => byId.get(id)).find((c): c is Candidate => c != null);
      if (g && rep) {
        const promoted: OrchestratorDecision["keep"][number] = {
          item: r.item,
          priority: src?.priority ?? priorityFromSeverity(rep.severity),
          category: src?.category ?? rep.category,
          title: src?.title || rep.title,
          body: src?.body || rep.problem,
          fix: src?.fix || rep.fix,
          agent_prompt: src?.agent_prompt || rep.agent_prompt,
        };
        if (src?.effort) promoted.effort = src.effort;
        if (src?.sub_label) promoted.sub_label = src.sub_label;
        if (src?.category_invalid) promoted.category_invalid = src.category_invalid;
        const outcome = await emitKeep(promoted, false);
        if (outcome === "kept") continue;
      }
    }
    emitted.add(r.item);
    dropGroup(r.item, r.reason);
  }
  for (const r of input.refuted) if (!decided.has(r.id)) dropGroup(r.id, `verifier refuted: ${r.refutation}`);
  // An item the orchestrator never decided is still an error (the run fails), but it stays visible in review.json.
  for (const id of inputItems.keys()) if (!decided.has(id)) dropGroup(id, "no orchestrator decision: the item was never kept or rejected");

  const order: Record<Priority, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
  findings.sort((a, b) => order[a.priority] - order[b.priority]);

  const lanes: Review["lanes"] = report.lanes.map(l => ({
    id: l.id,
    status: l.status,
    raw_findings: l.findings,
    ...(l.reason ? { reason: l.reason } : {}),
  }));
  const staticHits = report.candidates.filter(c => c.source === "static").length;
  if (staticHits > 0 && !lanes.some(l => l.id === "static")) lanes.push({ id: "static", status: "completed", raw_findings: staticHits });

  const walkthrough = decision.walkthrough.slice(0, 5).map(w => clip(w, 300));
  // A review with no candidates has nothing for the orchestrator to walk through; post a clean
  // review instead of failing the job. An empty walkthrough with findings is still an error.
  if (walkthrough.length === 0 && findings.length > 0) errors.push("walkthrough is empty");
  if (walkthrough.length === 0 && findings.length === 0) walkthrough.push("No issues found in this change.");
  const memory = applyMemorySkips(findings, dropped, report.candidates, opts?.memorySkips);
  return {
    review: {
      schema_version: 1,
      job_id: report.job_id,
      head_sha: report.head_sha,
      walkthrough,
      lanes,
      findings: memory.findings,
      dropped: memory.dropped,
      open_minor_findings: memory.open_minor_findings,
    },
    errors,
    demoted,
    notes,
  };
}
