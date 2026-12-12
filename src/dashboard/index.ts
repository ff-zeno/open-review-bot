import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { collectRunCost, sumSpend } from "../metrics/run-cost.ts";
import { providerFamily, summarizeProviderCosts, type ProviderCostSummary } from "../metrics/provider-costs.ts";
import type { QueueStore } from "../queue/store.ts";
import { finderCacheHits, type ModelCacheHit } from "../metrics/cache-hit.ts";

export type DashboardLaneFailure = { lane_id: string; family: string; reason: string; model?: string | null };
export type DashboardJob = { id: string; kind: "pre_pr" | "pull_request"; repo: string; pr: number | null; head_sha: string; base_sha: string | null; merge_base_sha: string | null; state: string; reason: string | null; created_at: string; updated_at: string; started_at: string | null; stage: string | null; stage_detail: string | null; stage_started_at: string | null; review_id: number | null; publication: string; has_result: boolean; title: string; shape: string; timings: Record<string, number>; started: string; requested_by?: string | null; base_ref?: string; force_full?: boolean; lanes?: string[]; lane_failures: DashboardLaneFailure[]; families_run: string[]; families_answered?: string[]; lanes_ran?: number; shadow?: boolean; today_posted?: number; today_failed?: number; cost_usd?: number | null; cost_unknown?: boolean; subscription_cost_usd?: number; subscription_tokens?: number; provider_costs?: ProviderCostSummary | null; cache_hits?: ModelCacheHit[] };
/** Who the page is rendered for. Never carries a token, token hash or session id. */
export type Viewer = { name: string; repositories: readonly string[] };
const escape = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const active = (j: DashboardJob) => ["queued", "preparing", "reviewing"].includes(j.state);
export const duration = (ms: number) => !Number.isFinite(ms) || ms < 0 ? "—" : ms < 1000 ? "<1s" : ms < 60000 ? `${Math.floor(ms / 1000)}s` : ms < 3600000 ? `${Math.floor(ms / 60000)}m ${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}s` : `${Math.floor(ms / 3600000)}h ${String(Math.floor(ms / 60000) % 60).padStart(2, "0")}m`;
async function text(path: string): Promise<string> { try { return await readFile(path, "utf8"); } catch { return ""; } }
function json(value: string): Record<string, unknown> { try { const parsed = JSON.parse(value); return parsed && typeof parsed === "object" ? parsed : {}; } catch { return {}; } }
const normalizedFamily = (model: string | null | undefined) => {
  if (model && ["ds", "glm", "ant", "other"].includes(model)) return model;
  const parts = (model ?? "").split("/");
  const family = providerFamily(parts.shift() ?? "", parts.join("/") || null);
  return family === "unknown" ? "other" : family;
};
const ranStatus = (status: string | null) => status === "completed" || status === "failed" || Boolean(status?.startsWith("failed:"));
const failedStatus = (status: string | null) => status === "failed" || Boolean(status?.startsWith("failed:"));
const laneReason = (status: string | null) => {
  const reason = status?.startsWith("failed:") ? status.slice("failed:".length) : status === "failed" ? "failed" : "";
  return reason || "failed";
};
/** Short label for a lane failure reason, for grouping. */
export const laneFailureLabel = (reason: string): string => {
  if (/\b402\b|credits?\b|positive balance|insufficient (?:funds|balance)/i.test(reason)) return "402 credits";
  if (/\b429\b|rate.?limit/i.test(reason)) return "429";
  if (/output cap/i.test(reason)) return "output cap";
  if (/stall|no model output|thinking loop/i.test(reason)) return "stall";
  if (/timeout|timed out/i.test(reason)) return "timeout";
  return "other";
};
/** Display name of a model: the Claude tier, else its family. */
export const modelLabel = (model: string | null | undefined, family?: string): string => {
  const name = (model ?? "").toLowerCase();
  for (const tier of ["haiku", "opus", "sonnet"]) if (name.includes(tier)) return tier[0]!.toUpperCase() + tier.slice(1);
  return familyLabel(family ?? normalizedFamily(model));
};
/** Failed lanes grouped by model and reason, largest group first: "GLM: 42 × 402 credits; DeepSeek: 1 × timeout". */
export const laneFailureSummary = (failures: readonly DashboardLaneFailure[]): string => {
  const groups = new Map<string, number>();
  for (const failure of failures) {
    const key = modelLabel(failure.model, normalizedFamily(failure.family)) + ": \u0000" + laneFailureLabel(failure.reason);
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  return [...groups].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([key, n]) => key.replace("\u0000", n + " × ")).join("; ");
};
/**
 * Rows for the dashboard and `status --verbose`. `repositories` restricts every row, count and "recent" slot to those
 * repositories (the HTTP dashboard passes only what the viewer may read); omitted means all (local operator CLI).
 */
export async function dashboardJobs(store: QueueStore, workDir: string, repositories?: readonly string[]): Promise<DashboardJob[]> {
  if (repositories && repositories.length === 0) return [];
  const scope = (col: string) => repositories ? `${col} IN (${repositories.map(() => "?").join(", ")})` : "1 = 1";
  const params = repositories ? [...repositories, ...repositories] : [];
  const rows = store.db.query(`SELECT j.*, p.review_id, r.completed_at AS finished_at, u.attempt AS usage_recorded_attempt, (j.state = 'completed' AND r.job_id IS NOT NULL) AS stored_result FROM jobs j LEFT JOIN posted_reviews p ON p.job_id = j.id LEFT JOIN review_results r ON r.job_id = j.id LEFT JOIN run_usage_recorded u ON u.job_id = j.id WHERE ${scope("j.repo")} AND (j.state IN ('queued','preparing','reviewing') OR (j.state IN ('completed','failed') AND datetime(j.updated_at) >= datetime('now','-7 days')) OR j.id IN (SELECT id FROM jobs WHERE ${scope("repo")} AND state IN ('completed','failed','skipped','unavailable') ORDER BY updated_at DESC, id DESC LIMIT 20)) ORDER BY j.repo, CASE WHEN j.state IN ('queued','preparing','reviewing') THEN 0 ELSE 1 END, j.created_at DESC`).all(...params) as (Omit<DashboardJob, "publication" | "has_result"> & { finished_at: string | null; attempt: number; usage_recorded_attempt: number | null; publication_state: string; stored_result: number })[];
  const jobIds = rows.map(row => String(row.id));
  const laneRows = (jobIds.length ? store.db.query(`SELECT job_id, lane_id, model, status FROM lane_runs WHERE job_id IN (${jobIds.map(() => "?").join(", ")}) ORDER BY job_id, lane_id`).all(...jobIds) : []) as { job_id: string; lane_id: string; model: string | null; status: string | null }[];
  const runsByJob = new Map<string, typeof laneRows>();
  for (const lane of laneRows) {
    const runs = runsByJob.get(lane.job_id);
    if (runs) runs.push(lane);
    else runsByJob.set(lane.job_id, [lane]);
  }
  return Promise.all(rows.map(async row => {
    const dir = join(workDir, "runs", row.id);
    const [pr, triageText, timingsText] = await Promise.all([text(join(dir, "pr.md")), text(join(dir, "triage.json")), text(join(dir, "pipeline-timings.json"))]);
    const triage = json(triageText); const rawTimings = json(timingsText);
    // Recorded sources survive run-dir cleanup. The run dir adds sources not recorded yet, unless the job is finished
    // and its current attempt is marked fully recorded; legacy, failed or partial recordings still get scanned.
    const recorded = store.runUsage(row.id);
    const seen = new Set(recorded.map(r => r.invocation));
    const complete = !["queued", "preparing", "reviewing"].includes(row.state) && row.usage_recorded_attempt === row.attempt;
    const live = complete ? [] : (await collectRunCost(dir)).sources.filter(s => !seen.has(s.invocation));
    const sources = [...recorded, ...live];
    const spend = sumSpend(sources);
    const provider_costs = sources.length > 0 || complete ? summarizeProviderCosts(sources, complete) : null;
    const cost_usd = sources.length === 0 ? null : spend.billed;
    // Some billed spend went unreported: the amount shown is a lower bound, never padded with an estimate.
    const cost_unknown = sources.some(s => !s.cost_known);
    const subscription_cost_usd = spend.subscription;
    const subscription_tokens = spend.subscription_tokens;
    let started = row.started_at ?? "";
    if (!started) {
      try {
        const artifacts = await readdir(dir, { withFileTypes: true });
        const mtimes = await Promise.all(artifacts.filter(entry => entry.isFile()).map(async entry => {
          try { return (await stat(join(dir, entry.name))).mtimeMs; } catch { return Infinity; }
        }));
        const earliest = Math.min(...mtimes);
        if (Number.isFinite(earliest)) started = new Date(earliest).toISOString();
      } catch { /* Historical run artifacts may have been removed. */ }
    }
    const timings: Record<string, number> = {};
    for (const [key, value] of Object.entries(rawTimings)) if (typeof value === "number" && Number.isFinite(value)) timings[key] = value;
    const title = row.title || pr.match(/## Title\s*\n([\s\S]*?)(?:\n## |$)/)?.[1]?.replace(/<[^>]*>/g, "").trim() || "";
    const selected = Array.isArray(triage.selected) ? triage.selected : [];
    const lanes = selected.flatMap(value => value && typeof value === "object" && "lane" in value && typeof value.lane === "string" ? [value.lane] : []);
    const laneRuns = runsByJob.get(row.id) ?? [];
    const families_run = [...new Set(laneRuns.filter(lane => ranStatus(lane.status)).map(lane => normalizedFamily(lane.model)))];
    const families_answered = [...new Set(laneRuns.filter(lane => lane.status === "completed").map(lane => normalizedFamily(lane.model)))];
    const lane_failures = laneRuns.filter(lane => failedStatus(lane.status)).map(lane => ({ lane_id: lane.lane_id, family: normalizedFamily(lane.model), reason: laneReason(lane.status), model: lane.model }));
    const lanes_ran = laneRuns.filter(lane => ranStatus(lane.status)).length;
    const { publication_state, stored_result, ...rest } = row;
    return { ...rest, publication: publication_state, has_result: stored_result === 1, updated_at: row.finished_at ?? row.updated_at, title, shape: typeof triage.shape === "string" ? triage.shape : "—", lanes, lane_failures, families_run, families_answered, lanes_ran, reason: row.reason || (typeof triage.reason === "string" ? triage.reason : null), shadow: row.reason === "shadow", timings, started, cost_usd, cost_unknown, subscription_cost_usd, subscription_tokens, provider_costs, cache_hits: finderCacheHits(sources) };
  }));
}
function elapsed(j: DashboardJob, now: Date) { return duration((active(j) ? now.getTime() : Date.parse(j.updated_at)) - Date.parse(j.started)); }
const SHA = /^[0-9a-f]{40}$/;
const repoPath = (repo: string) => repo.split("/").map(encodeURIComponent).join("/");
/** GitHub link for the row: the pull request, or the pinned compare view for pre-PR. Null when any part fails validation. */
function githubUrl(j: DashboardJob): string | null {
  if (j.kind === "pre_pr") return j.base_sha && SHA.test(j.base_sha) && SHA.test(j.head_sha) ? `https://github.com/${repoPath(j.repo)}/compare/${j.base_sha}...${j.head_sha}` : null;
  return Number.isInteger(j.pr) && j.pr! > 0 ? `https://github.com/${repoPath(j.repo)}/pull/${j.pr}` : null;
}
const fallbackTitle = (j: DashboardJob) => j.kind === "pre_pr" ? "(untitled pre-PR)" : "(title unavailable)";
const FAMILY_LABEL: Record<string, string> = { ds: "DeepSeek", glm: "GLM", ant: "Anthropic", other: "Other" };
const familyLabel = (family: string) => FAMILY_LABEL[family] ?? "Other";
const reasonText = (value: unknown) => String(value ?? "failed").replace(/\s+/g, " ").trim()
  .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
  .replace(/\b(?:api[_-]?key|token|password|secret)\s*[:=]\s*\S+/gi, "$1=[redacted]")
  .replace(/\b(?:sk|rk|pk|sess|key|token)(?:_|-)[A-Za-z0-9_-]{16,}\b/gi, "[redacted]") || "failed";
const truncateReason = (value: string, max = 160) => value.length > max ? `${value.slice(0, max - 1)}…` : value;
const shortUtc = (value: string) => {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "unknown";
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][date.getUTCMonth()];
  return `${date.getUTCDate()} ${month} ${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")} UTC`;
};
type FamilyOutage = { family: string; label: string; streak: number; since: string; reason: string };
/** Failures that mean the provider was unavailable. A lane that hit its output cap failed on its own content, so it is left out. */
const outageFailures = (job: DashboardJob, family: string) => (job.lane_failures ?? []).filter(failure => normalizedFamily(failure.family) === family && !/^\s*output cap reached\b/.test(failure.reason));
/** The review finished without the family: none of its lanes answered, and at least one failed for a provider reason. */
const familyMissing = (job: DashboardJob, family: string) =>
  !(job.families_answered ?? []).map(normalizedFamily).includes(family) && outageFailures(job, family).length > 0;
const familyOutages = (jobs: DashboardJob[]): FamilyOutage[] => {
  const finished = jobs.filter(job => !active(job)).sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id));
  const families = [...new Set(finished.flatMap(job => (job.families_run ?? []).map(normalizedFamily)))];
  return families.flatMap(family => {
    const familyJobs = finished.filter(job => (job.families_run ?? []).map(normalizedFamily).includes(family));
    if (!familyJobs.length || !familyMissing(familyJobs[0]!, family)) return [];
    const streak: DashboardJob[] = [];
    for (const job of familyJobs) {
      if (!familyMissing(job, family)) break;
      streak.push(job);
    }
    const latest = outageFailures(familyJobs[0]!, family)[0]!;
    return [{ family, label: familyLabel(family), streak: streak.length, since: streak.at(-1)!.updated_at, reason: truncateReason(reasonText(latest.reason)) }];
  });
};
const outageText = (outage: FamilyOutage) => `${outage.label} finder lanes are failing. ${outage.streak} recent reviews finished without ${outage.label} since ${shortUtc(outage.since)}. Latest error: ${outage.reason}. Reviews still complete with the other models, so coverage is reduced.`;
const coverageNote = (job: DashboardJob) => {
  if (job.state !== "completed" || !(job.lane_failures ?? []).length) return "";
  const failures = job.lane_failures ?? [];
  const total = Math.max(job.lanes_ran ?? 0, failures.length);
  const seen = new Set<string>();
  const details: string[] = [];
  for (const failure of failures) {
    const family = normalizedFamily(failure.family);
    const reason = truncateReason(reasonText(failure.reason));
    const key = `${family}\u0000${reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    details.push(`${familyLabel(family)}: ${reason}`);
  }
  return `Reduced coverage: ${failures.length} of ${total} finder lanes failed (${details.join("; ")})`;
};
const outageLines = (jobs: DashboardJob[]) => familyOutages(jobs).map(outage => `DEGRADED ${outageText(outage)}`);
export function renderText(jobs: DashboardJob[], now = new Date()): string {
  let repo = ""; const lines = [`Review status · ${now.toISOString()} (UTC)`, ...outageLines(jobs)];
  for (const j of jobs) {
    if (repo !== j.repo) { repo = j.repo; lines.push(`\n${repo}`); }
    const url = githubUrl(j);
    const anchor = j.kind === "pull_request" && url && j.review_id ? `#pullrequestreview-${j.review_id}` : "";
    const coverage = coverageNote(j);
    lines.push(`  ${j.kind === "pre_pr" ? "pre-PR" : `#${j.pr}`} ${j.title || fallbackTitle(j)} [${j.head_sha.slice(0, 8)}] ${j.shape} · ${j.state} · ${j.requested_by ?? "—"} · ${j.stage ?? "—"}${j.stage_detail ? ` ${j.stage_detail}` : ""} · ${elapsed(j, now)} · ${j.started}${j.reason ? ` · ${j.reason}` : ""}`, `    ${url ? url + anchor : "(no link)"}${Object.keys(j.timings).length ? ` · ${Object.entries(j.timings).map(([s, ms]) => `${s} ${duration(ms)}`).join(", ")}` : ""}${coverage ? `\n    ${coverage}` : ""}`);
  }
  return lines.join("\n");
}
const dashboardCss = "\n:root{\n  --bg:#f5f6f8; --surface:#fff; --surface-2:#f0f2f5; --border:#e1e4e9; --border-strong:#cfd4dc;\n  --fg:#15181d; --muted:#5b6370; --faint:#8b929d;\n  --accent:#2f5bd3; --accent-weak:#dfe7fb; --done:#9fb3e6; --track:#e6e9ee;\n  --ok:#17733f; --ok-bg:#e3f3e8; --err:#b9302a; --err-bg:#fbe8e6; --warn:#8f5600; --warn-bg:#fcf0d9;\n  --info:#2f5bd3; --info-bg:#e6edfc; --neutral:#4f5764; --neutral-bg:#eceff3;\n  --sh-skip:#6b7280; --sh-compact:#0b7a84; --sh-focused:#6d45c4; --sh-full:#b0540a;\n  --mono:ui-monospace,SFMono-Regular,\"SF Mono\",Menlo,Consolas,\"Liberation Mono\",monospace;\n  --radius:10px;\n}\n@media (prefers-color-scheme:dark){:root{\n  --bg:#0e1014; --surface:#161920; --surface-2:#1c2028; --border:#262b34; --border-strong:#353b47;\n  --fg:#e6e8ec; --muted:#9aa2ae; --faint:#6c7480;\n  --accent:#7ea2ff; --accent-weak:#1d2a4a; --done:#3e5591; --track:#262b34;\n  --ok:#5cc985; --ok-bg:#12271b; --err:#ff8078; --err-bg:#331715; --warn:#e6a94f; --warn-bg:#2d2110;\n  --info:#7ea2ff; --info-bg:#18223b; --neutral:#aab1bc; --neutral-bg:#232831;\n  --sh-skip:#9aa2ae; --sh-compact:#45c3cc; --sh-focused:#ad92ff; --sh-full:#f0a35a;\n}}\n*{box-sizing:border-box}\nhtml{-webkit-text-size-adjust:100%}\nbody{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,\"Segoe UI\",Roboto,sans-serif}\na{color:inherit;text-decoration:none}\na:hover{text-decoration:underline}\ncode{font-family:var(--mono);font-size:12.5px}\n.num{font-variant-numeric:tabular-nums}\n.wrap{max-width:1320px;margin:0 auto;padding:20px 24px 48px}\n\n/* ── Top bar ─────────────────────────────────────────── */\n.top{display:flex;align-items:baseline;justify-content:space-between;gap:8px 16px;flex-wrap:wrap;margin-bottom:14px}\n.top__brand{display:flex;align-items:baseline;gap:8px}\n.top__brand h1{margin:0;font-size:18px;font-weight:700;letter-spacing:-.01em}\n.top__sub{color:var(--muted);font-size:13px}\n.top__updated{margin:0;color:var(--muted);font-size:12.5px}\n.top__updated time{color:var(--fg);font-family:var(--mono);font-size:12px}\n\n/* ── Stale banner (hidden unless html.is-stale) ─────────── */\n.stale{display:none;align-items:center;gap:8px;margin:0 0 14px;padding:10px 12px;border-radius:8px;background:var(--warn-bg);color:var(--warn);font-weight:600;font-size:13px;border:1px solid color-mix(in srgb,var(--warn) 30%,transparent)}\n.is-stale .stale,.stale--demo{display:flex}\n\n/* ── Summary stats ──────────────────────────────────── */\n.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-bottom:26px}\n.stat{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:10px 14px;display:grid;grid-template-columns:auto 1fr;grid-template-rows:auto auto;align-content:start;column-gap:10px;align-items:baseline}\n.stat__n{grid-row:1 / span 2;font:700 28px/1 var(--mono);font-variant-numeric:tabular-nums;letter-spacing:-.02em}\n.stat__label{font-weight:600;font-size:13px}\n.stat__hint{color:var(--muted);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.stat--running .stat__n{color:var(--accent)}\n.stat--posted .stat__n{color:var(--ok)}\n.stat--failed.stat--alert{border-color:color-mix(in srgb,var(--err) 40%,var(--border));background:var(--err-bg)}\n.stat--failed.stat--alert .stat__n{color:var(--err)}\n.stat--zero .stat__n{color:var(--faint)}\n\n/* ── Sections ───────────────────────────────────────── */\n.section{margin-bottom:28px}\n.section__head{display:flex;align-items:baseline;gap:8px;margin:0 0 10px}\n.section__title{margin:0;font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}\n.count{font:600 12px/1 var(--mono);color:var(--muted);background:var(--neutral-bg);border-radius:999px;padding:3px 7px}\n.section__note{margin-left:auto;color:var(--faint);font-size:12px}\n\n/* ── Badges & chips ─────────────────────────────────── */\n.badge{display:inline-flex;align-items:center;justify-content:center;gap:5px;width:100px;height:22px;padding:0 6px;border-radius:999px;font-size:12px;font-weight:600;line-height:1;white-space:nowrap;border:1px solid transparent;flex:none}\n.badge__icon{font-size:11px;line-height:1}\n.badge--queued{background:var(--neutral-bg);color:var(--neutral)}\n.badge--preparing{background:var(--info-bg);color:var(--info);border-style:dashed;border-color:color-mix(in srgb,var(--info) 45%,transparent)}\n.badge--reviewing{background:var(--accent);color:var(--surface)}\n.badge--posted{background:var(--ok-bg);color:var(--ok)}\n.badge--failed{background:var(--err-bg);color:var(--err)}\n.badge--skipped{background:transparent;color:var(--muted);border-color:var(--border-strong)}\n.badge--reviewing .badge__icon{animation:pulse 1.6s ease-in-out infinite}\n\n.shape{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-width:84px;height:22px;padding:0 7px;border-radius:6px;font-size:12px;font-weight:600;white-space:nowrap;flex:none;color:var(--sh);border:1px solid color-mix(in srgb,var(--sh) 40%,transparent);background:color-mix(in srgb,var(--sh) 9%,transparent)}\n.shape__pips{display:inline-flex;gap:2px;align-items:flex-end}\n.shape__pips i{display:block;width:3px;border-radius:1px;background:currentColor}\n.shape__pips i:nth-child(1){height:5px}.shape__pips i:nth-child(2){height:8px}.shape__pips i:nth-child(3){height:11px}\n.shape--skip{--sh:var(--sh-skip)} .shape--skip .shape__pips i{opacity:.22}\n.shape--compact{--sh:var(--sh-compact)} .shape--compact .shape__pips i:nth-child(n+2){opacity:.22}\n.shape--focused{--sh:var(--sh-focused)} .shape--focused .shape__pips i:nth-child(3){opacity:.22}\n.shape--full{--sh:var(--sh-full)}\n.shape--pending{--sh:var(--faint);border-style:dashed;font-weight:500}\n\n.repo{display:inline-flex;align-items:center;flex:none;height:22px;max-width:100%;padding:0 7px;border-radius:6px;background:var(--surface-2);border:1px solid var(--border);font:500 12px/1 var(--mono);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--fg)}\n.repo__owner{color:var(--faint)}\n.chip{display:inline-flex;align-items:center;flex:none;gap:4px;height:20px;padding:0 6px;border-radius:5px;font-size:11.5px;font-weight:600;white-space:nowrap;color:var(--muted);border:1px solid var(--border)}\n.chip--master{color:var(--warn);background:var(--warn-bg);border-color:color-mix(in srgb,var(--warn) 35%,transparent)}\n.chip--shadow{border-style:dashed;color:var(--muted)}\n.sha{font-family:var(--mono);font-size:12px;color:var(--muted)}\n.lanes{color:var(--muted);font-size:12.5px}\n.lanes b{font-weight:600;color:var(--fg)}\n\n/* ── Active job card ────────────────────────────────── */\n.jobs{display:grid;gap:10px}\n.job{background:var(--surface);border:1px solid var(--border);border-left:3px solid var(--accent);border-radius:var(--radius);padding:14px 16px 14px 15px}\n.job--preparing{border-left-color:color-mix(in srgb,var(--info) 50%,transparent)}\n.job__head{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 16px;align-items:start}\n.job__line{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}\n.job__pr{font:600 13px/1 var(--mono);color:var(--accent)}\n.job__title{display:block;margin-top:6px;font-size:15px;font-weight:600;line-height:1.3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.job__clock{text-align:right}\n.job__clock-n{display:block;font:700 22px/1 var(--mono);font-variant-numeric:tabular-nums;letter-spacing:-.02em}\n.job__clock-l{display:block;margin-top:3px;font-size:11.5px;color:var(--muted)}\n.job__meta{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;margin-top:10px}\n.job__now{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 8px;margin-top:12px;font-size:13px}\n.job__now-stage{font-weight:700}\n.job__now-detail{font-family:var(--mono);font-size:12.5px;color:var(--accent);font-weight:600}\n.job__now-time{color:var(--muted)}\n.job__now-step{margin-left:auto;color:var(--faint);font-size:12px}\n\n/* Pipeline stepper: 11 stages */\n.steps{list-style:none;margin:8px 0 0;padding:0;display:grid;grid-template-columns:repeat(11,minmax(0,1fr));gap:6px 3px}\n.step{display:flex;flex-direction:column;gap:5px;min-width:0}\n.step__bar{position:relative;display:block;height:6px;border-radius:3px;background:var(--track);overflow:hidden}\n.step__fill{position:absolute;top:0;bottom:0;left:0;background:var(--accent);border-radius:3px}\n.step__name{font-size:11.5px;color:var(--faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.step__dur{font:11.5px/1 var(--mono);font-variant-numeric:tabular-nums;color:var(--faint);min-height:12px;white-space:nowrap}\n.step--done .step__bar{background:var(--done)}\n.step--done .step__name{color:var(--muted)}\n.step--done .step__dur{color:var(--muted)}\n.step--current .step__bar{background:var(--accent-weak)}\n.step--current .step__name{color:var(--fg);font-weight:700}\n.step--current .step__dur{color:var(--accent);font-weight:600}\n.step__fill--indeterminate{right:0;background:repeating-linear-gradient(-45deg,var(--accent) 0 6px,color-mix(in srgb,var(--accent) 60%,transparent) 6px 12px);background-size:17px 17px;animation:slide 1s linear infinite}\n.step--skipped .step__bar{background:repeating-linear-gradient(-45deg,var(--track) 0 2px,transparent 2px 5px)}\n.step--skipped .step__name{text-decoration:line-through;text-decoration-color:var(--faint)}\n\n/* ── Queue ──────────────────────────────────────────── */\n.list{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);margin:0;padding:0;list-style:none;overflow:hidden}\n.qrow{display:grid;grid-template-columns:26px minmax(0,1fr) auto;gap:4px 12px;align-items:center;padding:9px 14px}\n.qrow+.qrow{border-top:1px solid var(--border)}\n.qrow__pos{display:grid;place-items:center;width:24px;height:24px;border-radius:50%;background:var(--neutral-bg);color:var(--neutral);font:700 12px/1 var(--mono)}\n.qrow__main{display:flex;align-items:center;gap:6px 8px;flex-wrap:wrap;min-width:0}\n.qrow__title{flex:1 1 220px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.qrow__wait{text-align:right;color:var(--muted);font-size:12.5px;white-space:nowrap}\n.qrow__wait .num{color:var(--fg);font-family:var(--mono);font-size:12.5px}\n.pr{flex:none;font:600 12.5px/1 var(--mono);color:var(--accent);white-space:nowrap}\n\n/* ── Recent: one font, size, weight and colour for every text cell ─ */\n.rows{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);overflow:hidden}\n.row{display:grid;grid-template-columns:100px 150px 56px minmax(0,1fr) 84px 72px 80px 60px 70px;grid-template-areas:\"res repo num pr shape dur when cost link\";gap:4px 16px;align-items:center;padding:8px 16px;font-size:13px;font-weight:400;line-height:1.4;color:var(--fg)}\n.row+.row{border-top:1px solid var(--border)}\n.row--head{padding-top:7px;padding-bottom:7px;background:var(--surface-2);color:var(--faint);font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em}\n.row__res{grid-area:res}\n.row__repo{grid-area:repo;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.row__num{grid-area:num;white-space:nowrap;font-variant-numeric:tabular-nums}\n.row__pr{grid-area:pr;min-width:0}\n.row__shape{grid-area:shape}\n.row__shape .shape{width:84px}\n.row__dur{grid-area:dur;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}\n.row__when{grid-area:when;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}\n.row__cost{grid-area:cost;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}\n.row__link{grid-area:link;text-align:right;white-space:nowrap}\n.row__link a{color:var(--accent)}\n.row__link .none{color:var(--faint)}\n.row__line{display:flex;align-items:center;gap:8px;min-width:0}\n.row__title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.row__reason{margin-top:2px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.row--failed .row__reason{color:var(--err)}\n.row--failed{background:color-mix(in srgb,var(--err-bg) 45%,transparent)}\n.row__day{padding:5px 16px;background:var(--surface-2);color:var(--muted);font-size:11.5px;font-weight:700;letter-spacing:.04em;border-top:1px solid var(--border)}\n\n/* ── Empty states ───────────────────────────────────── */\n.empty{display:flex;align-items:center;gap:12px;padding:16px;border:1px dashed var(--border-strong);border-radius:var(--radius);color:var(--muted)}\n.empty__icon{display:grid;place-items:center;flex:none;width:30px;height:30px;border-radius:50%;background:var(--neutral-bg);color:var(--faint);font-size:14px}\n.empty__title{margin:0;color:var(--fg);font-weight:600;font-size:13.5px}\n.empty__text{margin:1px 0 0;font-size:12.5px}\n\n@keyframes pulse{0%,100%{opacity:1}50%{opacity:.35}}\n@keyframes slide{to{background-position:17px 0}}\n@media (prefers-reduced-motion:reduce){*{animation:none!important}}\n\n/* ── Phone ──────────────────────────────────────────── */\n@media (max-width:640px){\n  .wrap{padding:14px 12px 40px}\n  .stats{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-bottom:22px}\n  .stat{padding:9px 11px}\n  .stat__n{font-size:24px}\n  .stat__hint{white-space:normal}\n  .job{padding:12px 12px 12px 11px}\n  .job__title{white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;font-size:14.5px}\n  .job__clock-n{font-size:19px}\n  .job__now-step{margin-left:0}\n  .steps{grid-template-columns:repeat(4,minmax(0,1fr));gap:10px 4px}\n  .step--pending .step__dur{display:none}\n  .qrow{padding:9px 12px;gap:4px 10px}\n  .qrow__title{flex-basis:100%}\n  .row{grid-template-columns:100px 84px auto minmax(0,1fr);grid-template-areas:\"repo repo cost link\" \"num pr pr pr\" \"res shape dur when\";gap:6px 8px;padding:9px 12px}\n  .row__cost,.row__link{align-self:start}\n  .row--head{display:none}\n  .section__note{display:none}\n}\n";

const stages = ["triage", "route", "compress", "relmap", "static", "finders", "consolidate", "verify", "merge", "orchestrate", "post"];
const utc = (value: string | Date) => { const d = new Date(value); return Number.isFinite(d.getTime()) ? d.toISOString().replace("T", " ").slice(0, 19) + " UTC" : "unknown"; };
const iso = (value: string) => { const d = new Date(value); return Number.isFinite(d.getTime()) ? d.toISOString() : ""; };
const day = (value: string | Date) => iso(String(value)).slice(0, 10);
/** Inline stale-page check; the only script the dashboard runs. Its hash goes into the CSP `script-src`. */
const STALE_SCRIPT = 'if(Date.now()-Date.parse(document.documentElement.dataset.generated)>60000)document.documentElement.classList.add("is-stale")';
export const STALE_SCRIPT_CSP = `'sha256-${createHash("sha256").update(STALE_SCRIPT).digest("base64")}'`;

/** Additions for sign-in, identity, pre-PR and evidence; existing tokens only. */
const privateCss = `
.top__meta{display:flex;flex-direction:column;align-items:flex-end;gap:2px}
.top__who{margin:0;color:var(--muted);font-size:12.5px}
.top__who b{color:var(--fg);font-weight:600;overflow-wrap:anywhere}
.top__who form{display:inline;margin:0}
.linkbtn{padding:0;border:0;background:none;font:inherit;color:var(--accent);cursor:pointer}
.linkbtn:hover{text-decoration:underline}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.notice{display:flex;align-items:center;gap:8px;margin:0 0 14px;padding:10px 12px;border-radius:8px;font-weight:600;font-size:13px;border:1px solid}
.notice--err{background:var(--err-bg);color:var(--err);border-color:color-mix(in srgb,var(--err) 30%,transparent)}
.notice--info{background:var(--neutral-bg);color:var(--neutral);border-color:var(--border)}
.login{max-width:380px;margin:8vh auto 0;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:16px}
.login__title{margin:0 0 4px;font-size:15px;font-weight:600}
.login__text{margin:0 0 14px;color:var(--muted);font-size:12.5px}
.field{display:grid;gap:6px;margin:0 0 12px}
.field__label{font-size:13px;font-weight:600}
.field__input{height:36px;width:100%;padding:0 10px;border:1px solid var(--border-strong);border-radius:6px;background:var(--surface-2);color:var(--fg);font:14px/1 var(--mono)}
.btn{height:32px;padding:0 14px;border:0;border-radius:6px;background:var(--accent);color:var(--surface);font:inherit;font-size:13px;font-weight:600;cursor:pointer}
.chip--prepr{color:var(--info);background:var(--info-bg);border-color:color-mix(in srgb,var(--info) 35%,transparent)}
.chip--stale{color:var(--warn);background:var(--warn-bg);border-color:color-mix(in srgb,var(--warn) 35%,transparent)}
.chip--posting{border-style:dashed;color:var(--muted)}
.chip--err{color:var(--err);background:var(--err-bg);border-color:color-mix(in srgb,var(--err) 35%,transparent)}
a.chip{color:var(--accent)}
.stat--completed .stat__n{color:var(--ok)}
.badge--completed{background:var(--ok-bg);color:var(--ok)}
.badge--legacy{background:transparent;color:var(--muted);border-color:var(--border-strong)}
.by{color:var(--fg);font-size:13px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wrap{max-width:1480px}
.row{grid-template-columns:24px 140px 48px minmax(0,1fr) 80px 48px 56px 64px repeat(3,minmax(64px,max-content)) 36px 64px;grid-template-areas:"res repo num pr user shape dur when ds glm ant sub link"}
.row__res{display:flex;align-items:center}
.row--head .row__res{font-size:0;overflow:hidden}
.row__shape{display:flex;align-items:center}
.res{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;font-size:13px;font-weight:700;line-height:1;color:var(--muted)}
.res--completed{color:var(--ok)}
.res--failed{color:var(--err)}
.res--reviewing{color:var(--accent);animation:pulse 1.6s ease-in-out infinite}
.res--preparing{color:var(--info)}
.row__shape .shape{width:auto;min-width:0;height:22px;padding:0;border:0;background:transparent;gap:0}
.shape--1 .shape__pips i:nth-child(n+2){opacity:.22}
.shape--2 .shape__pips i:nth-child(3){opacity:.22}
.shape--skip .shape__pips i{opacity:1}
.shape--compact .shape__pips i:nth-child(n+2){opacity:1}
.shape--focused .shape__pips i:nth-child(3){opacity:1}
.shape--none{color:var(--faint);font-weight:400}
.row__user{grid-area:user;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row__cost--ds{grid-area:ds}
.row__cost--glm{grid-area:glm}
.row__cost--ant{grid-area:ant}
.row__sub{grid-area:sub;text-align:center;white-space:nowrap}
.row__sub--yes{color:var(--ok);font-weight:600}
.row__sub--no{color:var(--faint)}
.job__user,.qrow__user{display:inline-flex;align-items:baseline;gap:6px;min-width:0;max-width:100%}
.job__user{margin-top:6px}
.job__user-l,.qrow__user-l,.row__user-l,.row__sub-l,.row__cost-l{color:var(--muted);font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;flex:none}
.row__user-l,.row__sub-l,.row__cost-l{display:none}
.qrow{grid-template-columns:26px minmax(0,1fr) minmax(88px,auto) auto;grid-template-areas:"pos main user wait"}
.qrow__pos{grid-area:pos}
.qrow__main{grid-area:main}
.qrow__user{grid-area:user;justify-self:end}
.qrow__wait{grid-area:wait}
@media (max-width:1200px){
  .row{grid-template-columns:minmax(0,1fr) auto auto;grid-template-areas:"pr pr link" "ds glm ant" "user sub res" "repo num num";gap:6px 10px;padding:12px;align-items:start}
  .row__shape,.row__dur,.row__when,.row--head{display:none}
  .row__title{white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
  .row__user,.row__cost,.row__sub,.row__link,.row__res{min-height:40px;display:flex;align-items:center}
  .row__user-l,.row__sub-l,.row__cost-l{display:inline}
  .row__cost,.row__link,.row__res{justify-content:flex-end}
  .row__cost{gap:6px}
  .row__cost--ds{justify-content:flex-start}
  .row__sub{justify-content:flex-end;gap:6px}
  .row__user{gap:6px;min-width:0}
}
@media (max-width:820px){
  .top__meta{align-items:flex-start}
  .login{margin-top:16px}
  .field__input{height:44px;font-size:16px}
  .btn{height:44px;width:100%}
  .wrap{padding:14px 12px 40px}
  .row__link a,.row__num a,.pr,.job__pr{min-height:40px;min-width:40px;display:inline-flex;align-items:center;justify-content:center}
  .badge{width:auto}
  .qrow{grid-template-columns:26px minmax(0,1fr) auto;grid-template-areas:"pos main wait" "pos user wait";padding:10px 12px;gap:4px 10px}
  .qrow__user{justify-self:start;min-height:40px;align-items:center}
  .job__user{min-height:40px;align-items:center}
}
.rows{overflow:visible}
.row{grid-template-columns:24px 140px 48px minmax(0,1fr) 80px 48px 56px 64px 72px 64px;grid-template-areas:"res repo num pr user shape dur when cost link"}
.cost{grid-area:cost;position:relative;min-width:0;text-align:right;white-space:nowrap}
.cost__amt{font:12.5px/1.4 var(--mono);font-variant-numeric:tabular-nums;text-decoration:underline dotted;text-decoration-color:var(--faint);text-underline-offset:3px}
.cost__amt:hover,.cost__amt:focus-visible,.cost--open .cost__amt{color:var(--accent);text-decoration-style:solid;text-decoration-color:currentColor}
.job__meta>.cost{margin-left:auto}
.job__meta .row__cost-l{display:inline}
.bdp{position:absolute;right:-10px;top:calc(100% + 6px);z-index:3;width:min(340px,calc(100vw - 40px));display:grid;gap:4px;padding:12px 14px;background:var(--surface);border:1px solid var(--border-strong);border-radius:var(--radius);box-shadow:0 6px 20px color-mix(in srgb,#000 14%,transparent);font-size:12.5px;white-space:normal;text-align:left}
.bdp-backdrop{position:fixed;inset:0;z-index:2;cursor:default}
.bd__head{display:flex;justify-content:space-between;margin-top:6px;color:var(--muted);font-size:11px;font-weight:700;text-transform:uppercase}
.bd__line{display:flex;justify-content:space-between;gap:12px}
.bd__line span:last-child{font-family:var(--mono)}
.bd__note{color:var(--warn)}
.bd__footer{margin-top:5px;padding-top:8px;border-top:1px solid var(--border);color:var(--muted);font-size:12px}
.bd__footer p{margin:0}
.bd__foot{color:var(--muted);font-size:12px}
.band__line{display:flex;justify-content:space-between;gap:10px;color:var(--muted);font-size:12.5px}
.band__line b{color:var(--fg);font:600 12.5px/1.4 var(--mono);white-space:nowrap}
.meter--warn .meter__n,.meter--warn .band__hint{color:var(--warn)}
.bdp a{color:var(--accent)}
.band-phone{display:none}
@media(max-width:640px){.band-desktop{display:none}.band-phone{display:block}.band-phone>summary{padding:10px 14px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius)}}
.bandfold>summary{display:none}
.band{display:grid;grid-template-columns:1fr 1fr 1.8fr 1fr;gap:10px}
.band__card{display:flex;flex-direction:column;gap:4px;min-width:0;padding:10px 14px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius)}
.band__label{font-weight:600}
.band__n{font:700 22px/1.1 var(--mono)}
.band__hint{font-size:12px;color:var(--muted)}
.meters{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.meter{display:grid;gap:4px;min-width:0}
.meter__top{display:flex;justify-content:space-between}
.meter__n{font:700 15px/1 var(--mono)}
.meter__bar{height:8px;border-radius:4px;background:var(--track);overflow:hidden}
.meter__bar i{display:block;height:100%;background:var(--accent)}
.meter--warn .meter__bar i{background:var(--warn)}
.meter--old .meter__bar i{background:repeating-linear-gradient(135deg,var(--warn) 0 3px,transparent 3px 6px)}
@media (min-width:641px) and (max-width:1200px){.row{grid-template-columns:24px 150px 64px minmax(0,1fr) auto 64px;grid-template-areas:"res pr pr pr pr link" ". repo num user cost cost"}.row__shape,.row__dur,.row__when,.row--head{display:none}.band{grid-template-columns:repeat(3,minmax(0,1fr))}.band__allow{grid-column:1/-1;order:-1}}
@media (max-width:640px){.row{grid-template-columns:minmax(0,1fr) auto auto;grid-template-areas:"pr pr link" "user cost cost" "repo num res"}.bandfold>summary{display:block;padding:10px 14px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius)}.bandfold:not([open])>.band{display:none}.band{grid-template-columns:minmax(0,1fr);margin-top:8px}}
`;

const page = (title: string, refresh: boolean, generated: string) => '<!doctype html><html lang="en"'+(generated?' data-generated="'+generated+'"':'')+'><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'+(refresh?'<meta http-equiv="refresh" content="15">':'')+'<meta name="color-scheme" content="light dark"><meta name="referrer" content="same-origin"><title>'+escape(title)+'</title><style>'+dashboardCss+privateCss+'</style></head>';
const brand = '<div class="top__brand"><h1>open-review-bot</h1><span class="top__sub">review daemon</span></div>';

export type LoginNotice = "expired" | "signed-out" | "rejected" | null;

/** Sign-in page. Carries no job data, counts, repository names, refresh or script. */
export function renderLogin(notice: LoginNotice): string {
  const text = notice === "expired" ? "Your session ended. Sign in again." : notice === "signed-out" ? "Signed out." : notice === "rejected" ? "Token not accepted." : "";
  const box = text ? '<div class="notice notice--'+(notice === "rejected" ? "err" : "info")+'" role="'+(notice === "rejected" ? "alert" : "status")+'">'+text+'</div>' : "";
  return page("open-review-bot · sign in", false, "")+'<body><main class="wrap"><header class="top">'+brand+'</header>'+box+'<form class="login" method="post" action="/login"><h2 class="login__title">Sign in</h2><p class="login__text">Use your open-review-bot access token.</p><div class="field"><label class="field__label" for="token">Access token</label><input class="field__input" type="password" name="token" id="token" required autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></div><button class="btn" type="submit">Sign in</button></form></main></body></html>';
}

export function renderHtml(jobs: DashboardJob[], viewer: Viewer, now = new Date(), options: { query?: string } = {}): string {
  const stamp = now.toISOString(), today = day(stamp), clock = stamp.slice(11, 19) + " UTC";
  const running = jobs.filter(j => j.state === "reviewing" || j.state === "preparing").sort((a,b) => a.created_at.localeCompare(b.created_at));
  const queued = jobs.filter(j => j.state === "queued").sort((a,b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const finished = jobs.filter(j => !active(j)).sort((a,b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id));
  const owners = new Set(jobs.map(j => j.repo.split("/")[0]));
  const link = (href: string, cls: string, body: string, title = "") => '<a class="'+cls+'" href="'+escape(href)+'" target="_blank" rel="noopener noreferrer"'+(title?' title="'+escape(title)+'"':'')+'>'+body+'</a>';
  const linkOr = (href: string | null, cls: string, body: string, title = "") => href ? link(href, cls, body, title) : '<span class="'+cls+'"'+(title?' title="'+escape(title)+'"':'')+'>'+body+'</span>';
  const titleOf = (j: DashboardJob, cls: string) => linkOr(githubUrl(j), cls, escape(j.title || fallbackTitle(j)), j.title);
  const number = (j: DashboardJob, cls: string) => j.kind === "pre_pr" ? '<span class="chip chip--prepr" title="pre-PR review: no pull request">pre-PR</span>' : linkOr(githubUrl(j), cls, '#'+escape(j.pr));
  const by = (j: DashboardJob) => '<span class="by">'+escape(j.requested_by || "—")+'</span>';
  const repo = (j: DashboardJob) => { const parts=j.repo.split("/"); return '<span class="repo" title="'+escape(j.repo)+'">'+(owners.size > 1 ? '<span class="repo__owner">'+escape(parts.slice(0,-1).join("/"))+'/</span>' : '')+escape(parts.at(-1))+'</span>'; };
  // A completed badge needs a stored result; a `completed` row without one reads as unavailable.
  const display = (j: DashboardJob) => j.state === "completed" && !j.has_result ? "unavailable" : j.state;
  const badge = (j: DashboardJob) => { const s = display(j); const legacy = s === "unavailable"; const label = legacy ? (j.reason === "legacy-result-unavailable" ? "legacy" : "unavailable") : s; return '<span class="badge badge--'+(legacy?'legacy':escape(s))+'"><span class="badge__icon" aria-hidden="true">'+({queued:'⋯',preparing:'◌',reviewing:'●',completed:'✓',failed:'✕',skipped:'–',unavailable:'·'}[s] ?? '')+'</span>'+escape(label)+'</span>'; };
  const resGlyph = (j: DashboardJob) => { const s = display(j); const legacy = s === "unavailable" && j.reason === "legacy-result-unavailable"; const label = legacy ? "legacy" : s; const icon = ({queued:'⋯',preparing:'◌',reviewing:'●',completed:'✓',failed:'✕',skipped:'–',unavailable:legacy?'◦':'·'}[s] ?? '·'); return '<span class="res res--'+(legacy?'legacy':escape(s))+'" title="'+escape(label)+'" aria-label="'+escape(label)+'"><span aria-hidden="true">'+icon+'</span></span>'; };
  const shadow = (j: DashboardJob) => j.shadow || j.reason === "shadow";
  const shadowChip = (j: DashboardJob) => shadow(j) ? '<span class="chip chip--shadow" title="shadow mode: review is written locally, not posted to GitHub">shadow</span>' : '';
  const publicationChip = (j: DashboardJob) => {
    if (j.kind === "pre_pr" || shadow(j)) return '';
    const url = githubUrl(j);
    if (j.publication === "posted") return url && j.review_id ? link(url+'#pullrequestreview-'+j.review_id, 'chip chip--posted', 'posted ↗') : '<span class="chip">posted</span>';
    if (j.publication === "pending") return '<span class="chip chip--posting">posting</span>';
    if (j.publication === "failed") return '<span class="chip chip--err">post failed</span>';
    if (j.publication === "stale") return '<span class="chip chip--stale" title="'+escape('PR head moved; this evidence covers '+j.head_sha.slice(0,7)+' only')+'">stale</span>';
    return '';
  };
  const degradedChip = (j: DashboardJob) => j.state === "completed" && (j.lane_failures ?? []).length ? '<span class="chip chip--err" title="'+escape('Failed lanes: '+laneFailureSummary(j.lane_failures))+'">degraded</span>' : '';
  const evidence = (j: DashboardJob) => j.has_result ? link('/reviews/'+encodeURIComponent(j.id), '', 'Report')
    : j.state === "failed" ? '<span class="none" title="No result: run failed">—</span>'
    : display(j) === "unavailable" ? '<span class="none" title="'+(j.reason === "legacy-result-unavailable" ? 'Legacy run: no stored validated result' : 'No stored validated result')+'">no result</span>'
    : '<span class="none">—</span>';
  const shape = (j: DashboardJob, recent=false) => {
    const known=['skip','compact','focused','full'].includes(j.shape);
    if (!recent) return '<span class="shape shape--'+(known?j.shape:'pending')+'"'+(j.lanes?.length ? ' title="'+escape('lanes: '+j.lanes.join(', '))+'"' : '')+'><span class="shape__pips" aria-hidden="true"><i></i><i></i><i></i></span>'+escape(known?j.shape:'shape pending')+'</span>';
    const level = j.shape === 'full' ? 3 : j.shape === 'focused' ? 2 : (j.shape === 'compact' || j.shape === 'skip') ? 1 : 0;
    const label = level ? j.shape : '—';
    return level ? '<span class="shape shape--'+j.shape+' shape--'+level+'" title="'+escape(label)+'" aria-label="'+escape(label)+'"><span class="shape__pips" aria-hidden="true"><i></i><i></i><i></i></span></span>' : '<span class="shape shape--none" title="—" aria-label="—"><span aria-hidden="true">—</span></span>';
  };
  const shaTitle = (j: DashboardJob) => j.kind === "pre_pr" ? 'head '+j.head_sha+' · base '+(j.base_sha ?? 'unknown')+' · merge-base '+(j.merge_base_sha ?? 'pending') : 'head '+j.head_sha;
  const chips = (j: DashboardJob) => (j.base_ref ? '<span class="chip'+(j.base_ref==='master'?' chip--master':'')+'" title="base branch">→ '+escape(j.base_ref)+'</span>' : '')+shadowChip(j)+'<span class="sha" title="'+escape(shaTitle(j))+'">'+escape(j.head_sha.slice(0,7))+'</span>';
  const elapsedMs = (start: string, end=stamp) => Date.parse(end)-Date.parse(start);
  const time = (start: string, cls: string, label: string, end=stamp) => { const ms=elapsedMs(start,end); return '<time class="'+cls+'" datetime="'+(Number.isFinite(ms)?'PT'+Math.max(0,ms/1000)+'S':'')+'" title="'+escape(label+utc(start))+'">'+escape(duration(ms))+'</time>'; };
  const relative = (value: string) => { const ms=elapsedMs(value); return day(value)!==today ? iso(value).slice(11,16) : ms<60000?'just now':ms<3600000?Math.floor(ms/60000)+' min ago':Math.floor(ms/3600000)+' h ago'; };
  const stat = (kind:string,n:number,label:string,hint:string,title='') => '<div class="stat stat--'+kind+(n===0?' stat--zero':'')+(kind==='failed'&&n>0?' stat--alert':'')+'"><span class="stat__n">'+n+'</span><span class="stat__label">'+label+'</span><span class="stat__hint"'+(title?' title="'+escape(title)+'"':'')+'>'+escape(hint)+'</span></div>';
  const empty = (title:string, text='') => '<div class="empty"><span class="empty__icon" aria-hidden="true">–</span><div><p class="empty__title">'+title+'</p>'+(text?'<p class="empty__text">'+text+'</p>':'')+'</div></div>';
  const section = (id:string,title:string,n:number,body:string,note='') => '<section class="section" aria-labelledby="h-'+id+'"><div class="section__head"><h2 class="section__title" id="h-'+id+'">'+title+'</h2><span class="count">'+n+'</span>'+(note?'<span class="section__note">'+note+'</span>':'')+'</div>'+body+'</section>';
  const query = new URLSearchParams(options.query ?? "");
  const openCost = query.get("cost");
  const costHref = (id?: string) => { const q = new URLSearchParams(query); if (id) q.set("cost", id); else q.delete("cost"); return "/"+(q.size ? "?"+q.toString() : ""); };
  const money = (n: number) => "$"+n.toFixed(2);
  const providerNames: Record<string, string> = {
    refuseless: "Refuseless",
    "refuseless-flux": "Refuseless",
    openrouter: "OpenRouter",
    "openrouter-flux": "OpenRouter",
    anthropic: "Anthropic API",
    "anthropic-credits": "Anthropic API credits",
    deepinfra: "DeepInfra",
    "deepinfra-flux": "DeepInfra",
    openscale: "OpenScale",
    "openscale-flux": "OpenScale",
    xai: "xAI",
    openai: "OpenAI",
  };
  const costCell = (j: DashboardJob, running = false) => {
    const c = j.provider_costs;
    if (!c || j.cost_usd == null) return '<span class="cost cost--none">—</span>';
    const amount = money(j.cost_usd), opened = openCost === j.id;
    const families = [["ds","DeepSeek"],["glm","GLM"],["ant","Claude"],["other","Other providers"],["unknown","Unattributed"]] as const;
    const lines = families.flatMap(([key,label]) => {
      const routes = (c.cash_routes ?? []).filter(route => route.family === key);
      const result = routes.map(route => '<div class="bd__line"><span>'+escape(label+' · '+(providerNames[route.provider] ?? route.provider))+'</span><span>'+money(route.cost_usd)+'</span></div>');
      const remainder = c[key].cost_usd - routes.reduce((sum, route) => sum + route.cost_usd, 0);
      if (remainder > 0.000000001) result.push('<div class="bd__line"><span>'+label+'</span><span>'+money(remainder)+'</span></div>');
      return result;
    }).join('') || '<div class="bd__line"><span>No paid provider calls</span><span>$0.00</span></div>';
    const hits = (j.cache_hits ?? []).filter(hit => hit.input_tokens > 0).map(hit => { const provider = providerNames[hit.model.split('/')[0]!]; return '<div class="bd__line"><span>'+escape(modelLabel(hit.model)+(provider?' ('+provider+')':''))+' · '+hit.cached_tokens.toLocaleString("en-US")+' of '+hit.input_tokens.toLocaleString("en-US")+'</span><span>'+Math.round(hit.cached_tokens/hit.input_tokens*100)+'%</span></div>'; }).join('');
    const buckets = [c.ds,c.glm,c.ant,c.other,c.unknown];
    const tokens = (key: "input_tokens" | "output_tokens" | "cache_tokens") => buckets.reduce((sum,bucket) => sum + bucket[key],0).toLocaleString("en-US");
    const sub = c.anthropic_subscription_used == null ? 'unknown' : c.anthropic_subscription_used ? 'used' : 'not used';
    return '<div class="cost'+(opened?' cost--open':'')+'">'+(running?'<span class="row__cost-l">Cost so far </span>':'')+'<a class="cost__amt" href="'+escape(costHref(opened ? undefined : j.id))+'" aria-label="'+escape('Cost '+amount+(running?' so far':'')+'. '+(opened?'Hide':'Show')+' details')+'">'+amount+'</a>'+(opened?'<a class="bdp-backdrop" href="'+escape(costHref())+'" tabindex="-1" aria-hidden="true"></a><div class="bdp" role="group" aria-label="Cost details"><div class="bd__head">'+(running?'Cash so far':'Cash')+' <b>'+amount+'</b></div>'+lines+(hits?'<div class="bd__head">Finder cache hits · cached of all input</div>'+hits:'')+'<div class="bd__head">Subscriptions · not cash</div><div class="bd__line"><span>Claude subscription</span><span>'+sub+'</span></div><div class="bd__footer"><p>'+tokens("input_tokens")+' input · '+tokens("output_tokens")+' output · '+tokens("cache_tokens")+' cache.</p><p>Cash amounts are provider estimates, not invoices. Subscription figures are list-price equivalents.</p><a href="'+escape(costHref())+'">Close</a></div></div>':'')+'</div>';
  };
  const cards = running.map(j => {
    const current = stages.indexOf(j.stage ?? '');
    const detail = (j.stage_detail ?? '').replace(new RegExp('^'+(j.stage ?? '')+'(?:\\s+|$)'), '').trim();
    const steps = stages.map((s,i) => { const unpublished = s==='post' && j.kind==='pre_pr'; const state=unpublished?'skipped':i===current?'current':i<current?(j.timings[s]!==undefined?'done':'skipped'):'pending'; const ms=state==='current'?elapsedMs(j.stage_started_at ?? ''):j.timings[s]; const dur=state==='pending'?'':state==='skipped'?'—':duration(ms ?? NaN); const progress=detail.match(/(\d+)\s*\/\s*(\d+)/); const fill=state==='current'?progress&&Number(progress[2])>0?'<span class="step__fill" style="width:'+Math.max(0,Math.min(100,Math.round(Number(progress[1])/Number(progress[2])*100)))+'%"></span>':'<span class="step__fill step__fill--indeterminate"></span>':''; const title=unpublished?'post · not published (pre-PR)':s+' · '+(state==='current'?(detail?detail+' · ':'')+dur+' so far':state==='done'?dur:state); return '<li class="step step--'+state+'"'+(state==='current'?' aria-current="step"':'')+' title="'+escape(title)+'"><span class="step__bar">'+fill+'</span><span class="step__name">'+s+'</span><span class="step__dur">'+escape(dur)+'</span></li>'; }).join('');
    return '<article class="job job--'+escape(j.state)+'"><div class="job__head"><div><div class="job__line">'+badge(j)+repo(j)+number(j,'job__pr')+'</div>'+titleOf(j,'job__title')+'<span class="job__user"><span class="job__user-l">User</span>'+by(j)+'</span></div><div class="job__clock">'+time(j.started,'job__clock-n','started ')+'<span class="job__clock-l">running</span></div></div><div class="job__meta">'+shape(j)+(j.lanes?.length?'<span class="lanes">'+j.lanes.length+' '+(j.lanes.length===1?'lane':'lanes')+': '+j.lanes.map(l=>'<b>'+escape(l)+'</b>').join(', ')+'</span>':'')+chips(j)+costCell(j,true)+'</div><div class="job__now"><span class="job__now-stage">'+escape(j.stage||'preparing')+'</span>'+(detail?'<span class="job__now-detail">'+escape(detail)+'</span>':'')+time(j.stage_started_at || j.started,'job__now-time',j.stage?'stage started ':'started ').replace('</time>',' in stage</time>')+(current>=0?'<span class="job__now-step">stage '+(current+1)+' of '+stages.length+'</span>':'')+'</div><ol class="steps" aria-label="Pipeline stages">'+steps+'</ol></article>';
  }).join('');
  const queue = queued.map((j,i)=>'<li class="qrow"><span class="qrow__pos" aria-label="position '+(i+1)+'">'+(i+1)+'</span><div class="qrow__main">'+repo(j)+number(j,'pr')+titleOf(j,'qrow__title')+(['skip','compact','focused','full'].includes(j.shape)?shape(j):'')+chips(j)+'</div><span class="qrow__user"><span class="qrow__user-l">User</span>'+by(j)+'</span><span class="qrow__wait">waiting '+time(j.created_at,'num','')+'</span></li>').join('');
  let previousDay=today;
  const recent = finished.slice(0,20).map(j=>{ let divider=''; const d=day(j.updated_at); if(d!==previousDay){const yesterday=new Date(now.getTime()-86400000).toISOString().slice(0,10); divider='<div class="row__day">'+escape(d===yesterday?'Yesterday':new Date(j.updated_at).toLocaleDateString('en-GB',{weekday:'short',day:'numeric',month:'short',timeZone:'UTC'}))+'</div>'; previousDay=d;} const reason=j.state==='failed'?(j.stage?'at '+j.stage:'while preparing')+' — '+(j.reason||'unknown error'):j.state==='skipped'?(j.reason||'intentionally skipped'):coverageNote(j); const breakdown=stages.filter(s=>j.timings[s]!==undefined).map(s=>s+' '+duration(j.timings[s]!)).join(' · '); return divider+'<div class="row row--'+escape(display(j))+'" role="row"><span class="row__res">'+resGlyph(j)+'</span><span class="row__repo" title="'+escape(j.repo)+'">'+escape(owners.size>1?j.repo:j.repo.split('/').at(-1))+'</span><span class="row__num">'+number(j,'')+'</span><div class="row__pr"><div class="row__line">'+shadowChip(j)+titleOf(j,'row__title')+publicationChip(j)+degradedChip(j)+'</div>'+(reason?'<div class="row__reason" title="'+escape(reason)+'">'+escape(reason)+'</div>':'')+'</div><span class="row__user"><span class="row__user-l">User</span>'+by(j)+'</span><span class="row__shape">'+shape(j,true)+'</span><span class="row__dur" title="'+escape(breakdown)+'">'+time(j.started,'num','started ',j.updated_at)+'</span><time class="row__when" datetime="'+iso(j.updated_at)+'" title="'+utc(j.updated_at)+'">'+relative(j.updated_at)+'</time>'+costCell(j)+'<span class="row__link">'+evidence(j)+'</span></div>'; }).join('');
  const completed=finished.filter(j=>j.state==='completed'&&j.has_result&&day(j.updated_at)===today).length, failed=finished.filter(j=>j.state==='failed'&&day(j.updated_at)===today), lastFailure=failed[0];
  const scopeOwners = new Set(viewer.repositories.map(r => r.split("/")[0]));
  const shortName = (r: string) => scopeOwners.size > 1 ? r : r.split("/").at(-1)!;
  const scope = viewer.repositories.length === 0 ? 'no repositories'
    : viewer.repositories.length <= 3 ? viewer.repositories.map(r => escape(shortName(r))).join(', ')
    : '<span title="'+escape(viewer.repositories.join(', '))+'">'+viewer.repositories.length+' repositories</span>';
  const idle = viewer.repositories.length === 0 ? empty('No repositories are shared with this sign-in') : empty('Nothing running', (finished[0] ? 'Idle since '+relative(finished[0].updated_at)+'. ' : '')+'Reviews start from a mention of the bot on a pull request or a CLI submission.');
  const notices = familyOutages(jobs).map(outage => '<div class="notice notice--err" role="alert">'+escape(outageText(outage))+'</div>').join('');
  const todayJobs = finished.filter(j => day(j.updated_at) === today);
  const cashToday = todayJobs.reduce((n,j) => n + (j.cost_usd ?? 0),0);
  const cashRunning = running.reduce((n,j) => n + (j.cost_usd ?? 0),0);
  const cashWeek = finished.filter(j => Date.parse(j.updated_at) >= now.getTime() - 7 * 86400000 && Date.parse(j.updated_at) <= now.getTime()).reduce((n,j) => n + (j.cost_usd ?? 0),0);
  const sums = (key: "ds" | "glm" | "ant" | "other" | "unknown") => todayJobs.reduce((n,j) => n + (j.provider_costs?.[key].cost_usd ?? 0),0);
  const sourceLines = ([["Claude API credits",sums("ant")],["DeepSeek",sums("ds")],["GLM",sums("glm")],["Other providers",sums("other")],["Unattributed",sums("unknown")]] as const).filter(([,amount]) => amount > 0).map(([label,amount]) => '<span class="band__line"><span>'+label+'</span><b>'+money(amount)+'</b></span>').join('');
  const claudeReviews = todayJobs.filter(j => j.provider_costs?.anthropic_subscription_used === true).length;
  const claudeValueToday = todayJobs.reduce((n,j) => n + (j.provider_costs?.ant.subscription_cost_usd ?? 0),0);
  const bandContent = '<div class="band"><div class="band__card"><span class="band__label">Cash today</span><span class="band__n">'+money(cashToday)+'</span>'+sourceLines+'<span class="band__hint">finished reviews · + '+money(cashRunning)+' running · 7 days '+money(cashWeek)+'</span></div><div class="band__card"><span class="band__label">Subscriptions today · not cash</span><span class="band__line"><span>Claude · '+claudeReviews+(claudeReviews === 1 ? ' review' : ' reviews')+'</span><b>≈ '+money(claudeValueToday)+'</b></span><span class="band__hint">List-price value of subscription use</span></div></div>';
  const spendBand = '<section class="section"><div class="section__head"><h2 class="section__title">Spend</h2><span class="section__note">today since 00:00 UTC</span></div><div class="band-desktop">'+bandContent+'</div><details class="band-phone"><summary>'+money(cashToday)+' cash today</summary>'+bandContent+'</details></section>';
  return page('open-review-bot · '+running.length+' running · '+queued.length+' queued', true, stamp)+'<body><main class="wrap"><div class="stale" role="status"><span aria-hidden="true">⚠</span> This page hasn’t been rewritten since '+clock+' — the daemon may be stopped.</div><header class="top">'+brand+'<div class="top__meta"><p class="top__updated">Updated <time datetime="'+stamp+'" title="'+utc(stamp)+'">'+clock+'</time> · refreshes every 15 s</p><div class="top__who">Signed in as <b>'+escape(viewer.name)+'</b> · '+scope+' · <form method="post" action="/logout"><button class="linkbtn" type="submit">Sign out</button></form></div></div></header>'+notices+'<section class="stats" aria-label="Summary">'+stat('running',running.length,'Running',running.filter(j=>j.state==='reviewing').length+' reviewing · '+running.filter(j=>j.state==='preparing').length+' preparing')+stat('queued',queued.length,'Queued',queued[0]?'oldest waiting '+duration(elapsedMs(queued[0].created_at)):'none',queued[0]?utc(queued[0].created_at):'')+stat('completed',completed,'Completed today','since 00:00 UTC')+stat('failed',failed.length,'Failed today',lastFailure?'last '+relative(lastFailure.updated_at):'none',lastFailure?utc(lastFailure.updated_at):'')+'</section>'+spendBand+section('running','In progress',running.length,cards?'<div class="jobs">'+cards+'</div>':idle)+section('queued','Queued',queued.length,queue?'<ol class="list">'+queue+'</ol>':empty('Queue is empty'),'runs top to bottom')+section('recent','Recent',Math.min(20,finished.length),recent?'<div class="rows" role="table"><div class="row row--head" role="row"><span class="row__res">Result</span><span class="row__repo">Repository</span><span class="row__num">PR</span><span class="row__pr">Title</span><span class="row__user">User</span><span class="row__shape">Shape</span><span class="row__dur">Duration</span><span class="row__when">Finished</span><span class="row__cost">Cost</span><span class="row__link">Evidence</span></div>'+recent+'</div>':empty('No finished reviews yet','Completed, failed and skipped reviews appear here.'))+'</main><script>'+STALE_SCRIPT+'</script></body></html>';
}

export type SummaryMeta = { repository: string; kind: "pre_pr" | "pull_request"; pull_request: number | null; head_sha: string; base_sha: string | null; merge_base_sha: string | null; completed_at: string; publication: string; title: string | null; summary_markdown: string };

/** Plain-text result view: a fixed preamble, a blank line, then the stored summary verbatim (never rendered as HTML). */
export function renderSummaryText(m: SummaryMeta): string {
  const oneLine = (v: string | null) => (v ?? "").replace(/[\r\n]+/g, " ");
  return [
    `repository: ${m.repository}`,
    `kind: ${m.kind}`,
    m.kind === "pre_pr" ? "pull_request: pre-PR" : `pull_request: ${m.pull_request}`,
    `head_sha: ${m.head_sha}`,
    `base_sha: ${m.base_sha ?? ""}`,
    `merge_base_sha: ${m.merge_base_sha ?? ""}`,
    `completed_at: ${m.completed_at}`,
    `publication: ${m.kind === "pre_pr" ? "none" : m.publication}`,
    `title: ${oneLine(m.title)}`,
    "",
    m.summary_markdown,
  ].join("\n");
}

/** Token + base styles shared with the review report page. */
export const dashboardTokensCss = dashboardCss + privateCss;
