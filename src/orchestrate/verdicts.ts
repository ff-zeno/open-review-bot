import type { ConsolidatedReport } from "../lib/types.ts";
import type { CandidateVerdict, VerdictKind, VerdictMap } from "./types.ts";

const KINDS: Record<string, VerdictKind> = { upheld: "upheld", refuted: "refuted", inconclusive: "inconclusive" };

/**
 * Map verifier rows onto candidate ids. A row's finding_id may be
 * - a candidate id (stage 5 output), or
 * - an E1 replay id `<prefix>~<lane>:<index>`, where index counts that lane's lane-source candidates in report order.
 * Rows for other prefixes or unknown ids are ignored; unknown verdict words become inconclusive.
 */
export function mapVerdicts(report: ConsolidatedReport, rows: unknown, prefix?: string): VerdictMap {
  if (!Array.isArray(rows)) throw new Error("verdicts must be a JSON array");
  const known = new Set(report.candidates.map(c => c.id));
  const byLaneIndex = new Map<string, string>();
  const perLane = new Map<string, number>();
  for (const c of report.candidates) {
    if (c.source !== "lane") continue;
    const i = perLane.get(c.lane) ?? 0;
    perLane.set(c.lane, i + 1);
    byLaneIndex.set(`${c.lane}:${i}`, c.id);
  }
  const out: VerdictMap = new Map();
  for (const row of rows) {
    if (row == null || typeof row !== "object" || !("finding_id" in row) || typeof row.finding_id !== "string") continue;
    const fields: Record<string, unknown> = { ...row };
    const fid = row.finding_id;
    let id: string | undefined;
    if (known.has(fid)) id = fid;
    else if (prefix && fid.startsWith(`${prefix}~`)) id = byLaneIndex.get(fid.slice(prefix.length + 1));
    if (!id || out.has(id)) continue;
    const reason = [fields.reason, fields.counter_evidence].filter(s => typeof s === "string" && s.length > 0).join(" ");
    const v: CandidateVerdict = { verdict: KINDS[String(fields.verdict)] ?? "inconclusive", reason };
    if (typeof fields.p_real === "number" && Number.isFinite(fields.p_real)) v.p_real = fields.p_real;
    out.set(id, v);
  }
  return out;
}
