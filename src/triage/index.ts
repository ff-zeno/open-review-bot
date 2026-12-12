import { join } from "node:path";
import { LANE_CLASS } from "../finders/lanes.ts";
import type { GlobalConfig, RepoConfig } from "../lib/types.ts";
import { getPack, loadLaneMetadata } from "../packs/index.ts";
import { matchesAny } from "../prepare/match.ts";
import { filesFromDiff } from "../route/cluster.ts";
import { laneEligibility } from "../route/eligibility.ts";
import { costUsd, createOpenAIClient } from "../route/clients.ts";
import type { DecisionClient } from "../route/types.ts";

export type ReviewShape = "skip" | "compact" | "focused" | "full";
type FileClass = "code" | "tests" | "docs" | "generated" | "lockfile";
export interface TriageFacts {
  base: string;
  title: string;
  conventional_type: string | null;
  files: Record<FileClass, number>;
  changed_lines: Record<FileClass, number>;
  added_lines: Record<FileClass, number>;
  removed_lines: Record<FileClass, number>;
  weighted_code_lines: number;
  deletion_ratio: number;
  sensitive_paths: string[];
  already_reviewed_commits?: string;
  mechanical_p: number | null;
  critical_behavior_p: number | null;
}
export interface TriageResult {
  shape: ReviewShape;
  selected: { lane: string; p: number | null }[];
  skipped: { lane: string; p: number | null; reason: string }[];
  facts: TriageFacts;
  guardrails: string[];
  shape_reasons: string[];
  run_all_triggered: boolean;
  run_all_triggered_reason: string | null;
  ensemble: "standard" | "large";
  is_release: boolean;
  cost_usd: number;
  mechanical_p: number | null;
  critical_behavior_p: number | null;
  fallback_reason?: string;
}
export interface TriageOptions {
  diff: string;
  repo?: RepoConfig;
  cfg: GlobalConfig;
  baseBranch?: string;
  headBranch?: string;
  title?: string;
  forceFull?: boolean;
  runDir?: string;
  /** Job attempt making the call; stamped into triage.json so its spend is attributed to that attempt. */
  jobAttempt?: number;
  client?: DecisionClient;
  alreadyReviewedCommits?: string;
}

export function isReleasePr(
  baseRef: string | undefined,
  headRef: string | undefined,
  repo?: Pick<RepoConfig, "release_base" | "release_head">,
): boolean {
  return (baseRef ?? "") === (repo?.release_base ?? "master") && (headRef ?? "") === (repo?.release_head ?? "develop");
}
const DEFAULTS = {
  lane_threshold: .35, compact_max_files: 10, compact_max_lines: 300,
  full_min_files: 40, full_min_lines: 2000, critical_behavior_threshold: .9,
  master: { lane_threshold: .2, compact_max_files: 7, compact_max_lines: 200, full_min_files: 30, full_min_lines: 1500 },
};

function classify(path: string, generated: readonly string[]): FileClass {
  if (/(^|\/)(?:bun\.lockb?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.sum|Cargo\.lock|composer\.lock|poetry\.lock)$/.test(path)) return "lockfile";
  if (matchesAny(path, generated) || /(?:\.gen\.|\.generated\.|(^|\/)(?:generated|swagger)(?:\/|\.)|\.pb\.go$)/i.test(path)) return "generated";
  if (/(^|\/)(?:docs?|documentation)(\/|$)|\.(?:md|mdx|rst|txt)$/i.test(path)) return "docs";
  if (/(?:^|\/)(?:__tests__|tests?|specs?)(?:\/|$)|(?:[._](?:test|spec)\.[^/]+$)|_test\.go$/.test(path)) return "tests";
  return "code";
}
function counts(): Record<FileClass, number> { return { code: 0, tests: 0, docs: 0, generated: 0, lockfile: 0 }; }

/** One cheap decision request; deterministic guardrails always win over probabilities. */
export async function runTriage(opts: TriageOptions): Promise<TriageResult> {
  const repo = opts.repo;
  const pack = getPack(repo?.pack ?? "go");
  const files = filesFromDiff(opts.diff);
  const facts: TriageFacts = {
    base: opts.baseBranch ?? "unknown", title: opts.title ?? "",
    conventional_type: /^(\w+)(?:\([^)]*\))?!?:/.exec(opts.title ?? "")?.[1]?.toLowerCase() ?? null,
    files: counts(), changed_lines: counts(), added_lines: counts(), removed_lines: counts(),
    weighted_code_lines: 0, deletion_ratio: 0, sensitive_paths: [], mechanical_p: null, critical_behavior_p: null,
  };
  if (opts.alreadyReviewedCommits != null) facts.already_reviewed_commits = opts.alreadyReviewedCommits;
  for (const file of files) {
    const kind = classify(file.path, pack.generatedGlobs);
    facts.files[kind]++;
    facts.changed_lines[kind] += file.added + file.removed;
    facts.added_lines[kind] += file.added;
    facts.removed_lines[kind] += file.removed;
    if (matchesAny(file.path, repo?.sensitive_paths ?? [])) facts.sensitive_paths.push(file.path);
  }
  facts.weighted_code_lines = facts.added_lines.code + facts.removed_lines.code * .25;
  const added = Object.values(facts.added_lines).reduce((sum, count) => sum + count, 0);
  const removed = Object.values(facts.removed_lines).reduce((sum, count) => sum + count, 0);
  facts.deletion_ratio = added + removed > 0 ? removed / (added + removed) : 0;
  const available = repo ? Object.entries(repo.lanes).filter(([, lane]) => files.some(file => matchesAny(file.path, lane.triggers) && !matchesAny(file.path, lane.exclude ?? []))).map(([lane]) => lane) : [...pack.defaultLanes];
  const settings = { ...DEFAULTS, ...opts.cfg.stages?.triage };
  const thresholds = facts.base === "master" ? { ...settings, ...DEFAULTS.master, ...settings.master } : settings;
  const release = isReleasePr(opts.baseBranch, opts.headBranch, repo);
  const result: TriageResult = { shape: "full", selected: [], skipped: [], facts, guardrails: [], shape_reasons: [], run_all_triggered: false, run_all_triggered_reason: null, ensemble: release ? "large" : "standard", is_release: release, cost_usd: 0, mechanical_p: null, critical_behavior_p: null };
  let probabilities: Record<string, number> = {};
  try {
    const metadata = await loadLaneMetadata(opts.cfg.root, repo ?? { name: "triage", pack: "go" });
    const predicates: Record<string, string> = {};
    for (const lane of available) {
      const meta = metadata.find(item => item.lane === lane);
      if (!meta) throw new Error(`missing lane description: ${lane}`);
      predicates[lane] = `Would a ${lane} review likely find a real issue in this diff? Checks: ${meta.checks}. Relevant when: ${meta.relevant_when}. Return likelihood of an actionable defect, not merely topic relevance.`;
    }
    predicates.mechanical = "Is this diff only mechanical renames, deletions, generated output, or file moves without behavior changes?";
    predicates.critical_behavior = "Does this diff change behavior on an authentication, authorization, billing, money, or data-integrity path? Do not infer behavioral changes from generated files or names alone.";
    const client = opts.client ?? createOpenAIClient({});
    // Cap content, not file facts: every file remains represented even for large release diffs.
    const budget = Math.max(120, Math.floor(9000 / Math.max(1, files.length)));
    const summary = files.map(file => `${file.path} +${file.added} -${file.removed}\n${(file.patch ?? "").split("\n").filter(line => /^[+\-@]/.test(line) && !/^\+\+\+|^---/.test(line)).join("\n").slice(0, budget)}`).join("\n");
    const answer = await client.decide({ id: "triage", files, patch: `PR facts: ${JSON.stringify(facts)}\nCompact diff summary:\n${summary}`, tags: available, predicates });
    result.cost_usd = costUsd(client.id, answer.usage);
    probabilities = answer.probabilities ?? {};
    for (const name of Object.keys(predicates)) if (probabilities[name] == null || !Number.isFinite(probabilities[name]) || probabilities[name]! < 0 || probabilities[name]! > 1) throw new Error(`missing or invalid probability: ${name}`);
    result.mechanical_p = facts.mechanical_p = probabilities.mechanical!;
    result.critical_behavior_p = facts.critical_behavior_p = probabilities.critical_behavior!;
    for (const lane of available) {
      const p = probabilities[lane]!;
      if (p >= thresholds.lane_threshold) result.selected.push({ lane, p });
      else result.skipped.push({ lane, p, reason: `p below ${thresholds.lane_threshold}` });
    }
    const codeFiles = facts.files.code;
    const codeLines = facts.weighted_code_lines;
    const large = codeFiles > thresholds.full_min_files || codeLines > thresholds.full_min_lines;
    if (codeFiles === 0 && facts.files.tests === 0) {
      result.shape = "skip";
      result.shape_reasons.push("no code or test files: skip");
    } else if (result.mechanical_p >= .7 || facts.deletion_ratio >= .8) {
      result.shape = "compact";
      result.shape_reasons.push(`mechanical/deletion compact: mechanical_p ${result.mechanical_p}, deletion ratio ${facts.deletion_ratio}; weighted code lines ${codeLines} (added ${facts.added_lines.code} + removed ${facts.removed_lines.code} × 0.25)`);
    } else if (large && result.critical_behavior_p >= settings.critical_behavior_threshold) {
      result.shape = "full";
      result.run_all_triggered = true;
      result.run_all_triggered_reason = `large code change (files ${codeFiles} > ${thresholds.full_min_files} or weighted code lines ${codeLines} > ${thresholds.full_min_lines}) with critical_behavior_p ${result.critical_behavior_p} >= ${settings.critical_behavior_threshold}`;
      result.shape_reasons.push(result.run_all_triggered_reason);
    } else if (large && facts.base === "master") {
      result.shape = "full";
      result.shape_reasons.push(`large code change (files ${codeFiles} > ${thresholds.full_min_files} or weighted code lines ${codeLines} > ${thresholds.full_min_lines}) with master base; lanes not forced`);
    } else if (codeFiles <= thresholds.compact_max_files && codeLines <= thresholds.compact_max_lines) {
      result.shape = "compact";
      result.shape_reasons.push(`within compact thresholds: code files ${codeFiles} <= ${thresholds.compact_max_files}, weighted code lines ${codeLines} <= ${thresholds.compact_max_lines}`);
    } else {
      result.shape = "focused";
      result.shape_reasons.push(`size requires focused depth: code files ${codeFiles}, weighted code lines ${codeLines}; compact maxima ${thresholds.compact_max_files} files/${thresholds.compact_max_lines} lines`);
    }
  } catch (error) {
    result.shape = "full";
    result.fallback_reason = error instanceof Error ? error.message : String(error);
    result.guardrails.push("decision failure: full fallback");
    result.run_all_triggered = true;
    result.run_all_triggered_reason = `decision failure: ${result.fallback_reason}`;
    result.shape_reasons.push(result.run_all_triggered_reason);
  }
  const select = (lane: string) => {
    if (!result.selected.some(item => item.lane === lane)) result.selected.push({ lane, p: probabilities[lane] ?? null });
    result.skipped = result.skipped.filter(item => item.lane !== lane);
  };
  const mechanicalCompact = result.shape === "compact" &&
    ((result.mechanical_p != null && result.mechanical_p >= .7) || facts.deletion_ratio >= .8);
  const eligibleFor = (lane: string) => files.some(file =>
    laneEligibility(file.path, { repo, packLanes: pack.defaultLanes, generatedGlobs: pack.generatedGlobs }).has(lane),
  );
  if (eligibleFor("correctness")) { select("correctness"); result.guardrails.push("code change: correctness required"); }
  if (eligibleFor("other-code")) { select("other-code"); result.guardrails.push("non-primary code or data: other-code required"); }
  if (facts.files.tests > 0) {
    select("correctness");
    if (repo ? "tests" in repo.lanes : pack.defaultLanes.includes("tests")) select("tests");
    result.guardrails.push("test change: correctness and available tests lane required");
  }
  if (repo?.pack === "react-ts" && files.some(file => classify(file.path, pack.generatedGlobs) === "code" && file.path.endsWith(".tsx"))) {
    select("a11y-ux");
    result.guardrails.push("non-test TSX component: a11y-ux required");
  }
  if (facts.sensitive_paths.length > 0) {
    select("security");
    result.guardrails.push(mechanicalCompact
      ? "sensitive path: security required in mechanical compact checklist"
      : "sensitive path: security required; at least focused");
    if (!mechanicalCompact && (result.shape === "skip" || result.shape === "compact")) result.shape = "focused";
  }
  if (result.critical_behavior_p != null && result.critical_behavior_p >= settings.critical_behavior_threshold) {
    select("security");
    if (repo ? "docs-kb" in repo.lanes : pack.defaultLanes.includes("docs-kb")) select("docs-kb");
    result.guardrails.push(`critical_behavior_p ${result.critical_behavior_p} >= ${settings.critical_behavior_threshold}: security required; ${mechanicalCompact ? "mechanical compact checklist" : "at least focused"}`);
    if (!mechanicalCompact && (result.shape === "skip" || result.shape === "compact")) result.shape = "focused";
  }
  if (opts.forceFull) {
    result.shape = "full";
    result.run_all_triggered = true;
    result.run_all_triggered_reason = "explicit full review";
    result.guardrails.push(result.run_all_triggered_reason);
  }
  if (result.is_release && result.shape !== "skip") {
    result.ensemble = "large";
    result.shape = "full";
    result.guardrails.push("release PR: large ensemble; lanes follow cross-cutting vs local classes");
  }
  if ((result.shape === "focused" || result.shape === "full") &&
      (repo ? "hygiene" in repo.lanes : pack.defaultLanes.includes("hygiene")) &&
      eligibleFor("hygiene")) {
    select("hygiene");
    result.guardrails.push(`${result.shape} review: hygiene required`);
  }
  result.shape_reasons.push(...result.guardrails);
  if (result.run_all_triggered) {
    available.forEach(select);
  } else if (result.is_release && result.shape !== "skip") {
    for (const lane of available) if (LANE_CLASS[lane]) select(lane);
  } else if (result.shape === "skip") {
    const docs = facts.files.docs > 0 && (repo ? "docs-kb" in repo.lanes : pack.defaultLanes.includes("docs-kb"));
    result.selected = docs ? [{ lane: "docs-kb", p: probabilities["docs-kb"] ?? null }] : [];
    result.skipped = available.filter(lane => !result.selected.some(item => item.lane === lane)).map(lane => ({ lane, p: probabilities[lane] ?? null, reason: "docs/generated/lockfile only: nothing to review" }));
  }
  for (const lane of Object.keys(repo?.lanes ?? {})) {
    if (!available.includes(lane) && !result.selected.some(item => item.lane === lane)) {
      result.skipped.push({ lane, p: null, reason: "no changed file matched lane triggers" });
    }
  }
  if (opts.runDir) await Bun.write(join(opts.runDir, "triage.json"), `${JSON.stringify({ ...result, job_attempt: opts.jobAttempt ?? 1 }, null, 2)}\n`);
  return result;
}

export function triageSummary(result: TriageResult): string {
  const lanes = result.selected.map(item => item.lane).join(", ") || "none";
  const skipped = result.skipped.map(item => `${item.lane}${item.p == null ? "" : ` (p ${item.p.toFixed(2)})`}`).join(", ") || "none";
  return `Review shape: ${result.shape} · lanes: ${lanes} · skipped: ${skipped}`;
}
