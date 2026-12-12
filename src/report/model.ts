import { findingId } from "../post/render.ts";
import type { Category, Effort, Priority, Review, ReviewFinding } from "../lib/types.ts";

export type { Priority };

export type ReportItem = ReviewFinding & { id: string; minor: boolean };

export type ReportModel = {
  items: ReportItem[];
  counts: Record<Priority, number>;
  attention: ReportItem[];
  minor: ReportItem[];
};

export type ReportMeta = {
  repository: string;
  kind: "pre_pr" | "pull_request";
  pull_request: number | null;
  title: string | null;
  head_sha: string;
  base_sha: string | null;
  requested_by: string;
  completed_at: string;
  report_url: string;
};

export type ReportFindingRow = {
  id: string;
  priority: Priority;
  minor: boolean;
  title: string;
  file: string;
  line: number | null;
  category: Category;
  effort: Effort | null;
  verifier: ReviewFinding["verifier"] | null;
};

export type ReportAnnotation = {
  url: string;
  counts: { P0: number; P1: number; P2: number; P3: number };
  needs_attention: ReportFindingRow[];
  findings: ReportFindingRow[];
};

export type TriageFinding = {
  id: string;
  priority: Priority;
  minor: boolean;
  category: Category;
  effort: Effort | null;
  sub_label: string | null;
  file: string;
  line: number | null;
  title: string;
  body: string;
  fix: string;
  evidence: string;
  agent_prompt: string;
  lanes: string[];
  verifier: ReviewFinding["verifier"] | null;
};

export type TriageModel = {
  schema_version: 1;
  job_id: string;
  repository: string | null;
  kind: "pre_pr" | "pull_request" | null;
  pull_request: number | null;
  title: string | null;
  head_sha: string;
  base_sha: string | null;
  requested_by: string | null;
  completed_at: string | null;
  report_url: string | null;
  verdict: string;
  counts: Record<Priority, number>;
  needs_attention: TriageFinding[];
  minor: TriageFinding[];
  findings: TriageFinding[];
  walkthrough: string[];
};

const EMPTY_COUNTS: ReportAnnotation["counts"] = { P0: 0, P1: 0, P2: 0, P3: 0 };

/** Stable F001… ids are 1-based positions in `review.findings`, matching the GitHub comment. */
export function buildReportModel(review: Review): ReportModel {
  const items: ReportItem[] = review.findings.map((f, i) => ({ ...f, id: findingId(i + 1), minor: f.priority === "P3" }));
  const counts: ReportAnnotation["counts"] = { ...EMPTY_COUNTS };
  for (const f of items) counts[f.priority]++;
  return { items, counts, attention: items.filter(f => !f.minor), minor: items.filter(f => f.minor) };
}

export function reportUrl(origin: string, jobId: string): string {
  return `${origin.replace(/\/+$/, "")}/reviews/${encodeURIComponent(jobId)}`;
}

function row(f: ReportItem): ReportFindingRow {
  return {
    id: f.id,
    priority: f.priority,
    minor: f.minor,
    title: f.title,
    file: f.file,
    line: f.line,
    category: f.category,
    effort: f.effort ?? null,
    verifier: f.verifier ?? null,
  };
}

export function annotateReport(review: Review, jobId: string, origin: string): ReportAnnotation {
  const m = buildReportModel(review);
  return {
    url: reportUrl(origin, jobId),
    counts: m.counts,
    needs_attention: m.attention.map(row),
    findings: m.items.map(row),
  };
}

export function verdictText(counts: ReportAnnotation["counts"]): string {
  const attention = counts.P0 + counts.P1 + counts.P2;
  const parts = (["P0", "P1", "P2"] as const).filter(p => counts[p]).map(p => `${counts[p]} ${p}`);
  if (attention) {
    const start = counts.P0 + counts.P1 ? ` Start with ${counts.P0 ? "P0" : "P1"}.` : "";
    const minor = counts.P3 ? ` · ${counts.P3} minor` : "";
    return `${attention} ${attention === 1 ? "finding needs" : "findings need"} attention (${parts.join(", ")})${minor}.${start}`;
  }
  if (counts.P3) {
    return `Nothing needs attention. ${counts.P3} minor ${counts.P3 === 1 ? "finding" : "findings"}, safe to fix in one pass.`;
  }
  return "No findings.";
}

export function formatResultHuman(report: ReportAnnotation): string {
  const lines = [verdictText(report.counts)];
  for (const f of report.needs_attention) {
    const loc = f.line == null ? f.file : `${f.file}:${f.line}`;
    lines.push(`${f.id}  ${f.priority}  ${loc}  ${f.title}`);
  }
  lines.push(`${report.counts.P3} minor`);
  lines.push(`Report: ${report.url}`);
  return lines.join("\n");
}

export function reportMetaFromStatus(
  status: {
    job_id: string;
    repository: string;
    kind: "pre_pr" | "pull_request";
    pull_request: number | null;
    title: string | null;
    head_sha: string;
    base_sha: string | null;
    requested_by: string | null;
    result: { completed_at: string; report?: { url: string } } | null;
  },
  origin: string,
): ReportMeta {
  return {
    repository: status.repository,
    kind: status.kind,
    pull_request: status.pull_request,
    title: status.title,
    head_sha: status.head_sha,
    base_sha: status.base_sha,
    requested_by: status.requested_by ?? "—",
    completed_at: status.result?.completed_at ?? "",
    report_url: status.result?.report?.url ?? reportUrl(origin, status.job_id),
  };
}

export function buildTriageModel(
  review: Review,
  meta?: Omit<ReportMeta, "report_url"> & { report_url?: string | null },
): TriageModel {
  const m = buildReportModel(review);
  const findings: TriageFinding[] = m.items.map(f => ({
    id: f.id,
    priority: f.priority,
    minor: f.minor,
    category: f.category,
    effort: f.effort ?? null,
    sub_label: f.sub_label ?? null,
    file: f.file,
    line: f.line,
    title: f.title,
    body: f.body,
    fix: f.fix,
    evidence: f.evidence,
    agent_prompt: f.agent_prompt,
    lanes: [...f.lanes],
    verifier: f.verifier ?? null,
  }));
  return {
    schema_version: 1,
    job_id: review.job_id,
    repository: meta?.repository ?? null,
    kind: meta?.kind ?? null,
    pull_request: meta?.pull_request ?? null,
    title: meta?.title ?? null,
    head_sha: meta?.head_sha ?? review.head_sha,
    base_sha: meta?.base_sha ?? null,
    requested_by: meta?.requested_by ?? null,
    completed_at: meta?.completed_at ?? null,
    report_url: meta?.report_url || null,
    verdict: verdictText(m.counts),
    counts: m.counts,
    needs_attention: findings.filter(f => !f.minor),
    minor: findings.filter(f => f.minor),
    findings,
    walkthrough: [...review.walkthrough],
  };
}

export function defaultTriagePath(cwd: string, jobId: string): string {
  return `${cwd.replace(/\/+$/, "")}/.open-review-bot/triage-${jobId}.html`;
}
