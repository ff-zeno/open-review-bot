import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Category, DiffHunks, Effort, Manifest, Priority, Review, ReviewFinding } from "../lib/types.ts";
import {
  DROP_REFUTED_BEFORE,
  DROP_SINGLE_MODEL_LOW,
  DROP_STILL_OPEN_PREFIX,
  DROP_WONTFIX_PREFIX,
} from "../memory/index.ts";
import { triageSummary, type TriageResult } from "../triage/index.ts";
import { providerFamily } from "../metrics/provider-costs.ts";
import { validateRun } from "./validate.ts";

export type LaneMetrics = Record<string, { duration?: string | number; cost?: string | number }>;

export interface InlineComment {
  path: string;
  line: number;
  side: "RIGHT";
  commit_id: string;
  body: string;
}

export type ExtraCommentKind = "table" | "details";

/** Follow-up issue comments posted after the review, in order. */
export interface ExtraSummaryComment {
  kind: ExtraCommentKind;
  body: string;
}

export type ReviewEvent = "COMMENT" | "APPROVE";

export interface PostPlan {
  summaryMarkdown: string;
  extraComments: ExtraSummaryComment[];
  inline: InlineComment[];
  summaryOnly: ReviewFinding[];
  commitSha: string;
  /** APPROVE only when triage decided the PR needs no review and nothing was found. */
  event: ReviewEvent;
}

const PRIORITY_RANK: Record<Priority, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

export const PRIORITY_DOT: Record<Priority, string> = { P0: "⛔", P1: "🔴", P2: "🟠", P3: "🔵" };

export const CATEGORY_HEADER: Record<Category, string> = {
  security: "🔒 Security",
  correctness: "🐞 Correctness",
  runtime: "⚙️ Runtime & Reliability",
  contracts: "📜 API Contracts",
  tests: "🧪 Tests",
  hygiene: "🧹 Maintainability & Code Quality",
  docs: "📝 Docs",
  data: "🗄️ Data Integrity",
  deploy: "🚀 Deploy & Infra",
  performance: "📈 Performance",
  a11y: "♿ Accessibility",
  ux: "🎨 User Experience",
};

export const EFFORT_HEADER: Record<Effort, string> = {
  quick: "⚡ Quick win",
  moderate: "🔧 Moderate",
  involved: "🏗️ Involved",
};

const TITLE_MAX = 70;
/** GitHub issue/review comment limit is 65_536; stay under with margin. */
export const COMMENT_MAX = 60_000;
const COVERAGE_FAMILY_LABEL: Record<string, string> = { ds: "DeepSeek", glm: "GLM", ant: "Anthropic", other: "Other" };
const coverageFamily = (model: string | null | undefined) => {
  const parts = (model ?? "").split("/");
  const family = providerFamily(parts.shift() ?? "", parts.join("/") || null);
  return family === "unknown" ? "other" : family;
};
const coverageFamilyLabel = (family: string) => COVERAGE_FAMILY_LABEL[family] ?? "Other";
const coverageReason = (reason: string | undefined) => String(reason ?? "failed").replace(/\s+/g, " ").trim()
  .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
  .replace(/\b(?:api[_-]?key|token|password|secret)\s*[:=]\s*\S+/gi, "$1=[redacted]")
  .replace(/\b(?:sk|rk|pk|sess|key|token)(?:_|-)[A-Za-z0-9_-]{16,}\b/gi, "[redacted]") || "failed";
const coverageTruncate = (value: string, max = 160) => value.length > max ? `${value.slice(0, max - 1)}…` : value;
function reducedCoverageLine(review: Review, manifest: Manifest): string | null {
  const ran = review.lanes.filter(lane => lane.status !== "skipped");
  const failed = ran.filter(lane => lane.status === "failed");
  if (!failed.length) return null;
  const groups = new Map<string, string[]>();
  for (const lane of failed) {
    const model = manifest.lanes.find(candidate => candidate.id === lane.id)?.model;
    const family = coverageFamily(model);
    const reason = coverageTruncate(coverageReason(lane.reason));
    const reasons = groups.get(family) ?? [];
    if (!reasons.includes(reason)) reasons.push(reason);
    groups.set(family, reasons);
  }
  const order = ["ds", "glm", "ant", "other"];
  const details = [...groups.entries()]
    .sort(([a], [b]) => (order.indexOf(a) < 0 ? order.length : order.indexOf(a)) - (order.indexOf(b) < 0 ? order.length : order.indexOf(b)) || a.localeCompare(b))
    .map(([family, reasons]) => `${coverageFamilyLabel(family)}: ${reasons.join(" / ")}`)
    .join("; ");
  return `⚠️ Reduced coverage: ${failed.length} of ${ran.length} finder lanes failed — ${details}. Findings come from the remaining lanes only.`;
}

function staticSkippedLine(staticErrors: readonly string[] | undefined, manifest: Manifest): string | null {
  const raw = staticErrors !== undefined
    ? staticErrors
    : (() => {
        const reason = manifest.lanes.find(l => l.id === "static")?.skip_reason ?? "";
        const prefix = "static checks skipped: ";
        return reason.startsWith(prefix) ? [reason.slice(prefix.length)] : [];
      })();
  const details = raw.map(e => coverageTruncate(coverageReason(e))).filter(Boolean);
  if (!details.length) return null;
  return `⚠️ Static checks skipped: ${details.join("; ")}.`;
}

const TABLE_HEADER = "|  | ID | Title | Location |\n|---|---|---|---|";

/** Why a finding got no inline comment. */
export type OverflowReason = "minor" | "inline_cap" | "outside_diff" | "no_line";

const REASON_LABEL: Record<OverflowReason, string> = {
  minor: "minor",
  inline_cap: "inline cap",
  outside_diff: "outside diff",
  no_line: "no line",
};

/**
 * Review-scoped finding ID: `F` and the 1-based position in `review.findings`, zero-padded to three digits
 * (F001, F042, F1000). It depends only on the position, so re-rendering, leaving findings out, or a different
 * comment split never changes it. It names a finding only within its own review.
 */
export function findingId(position: number): string {
  return `F${String(position).padStart(3, "0")}`;
}

interface OverflowEntry {
  f: ReviewFinding;
  id: string;
  reason: OverflowReason;
}

function escapeCell(s: string): string {
  return s.replaceAll("|", "\\|").replaceAll("\r\n", " ").replaceAll("\n", " ").replaceAll("\r", " ");
}

function inHunk(hunks: DiffHunks, file: string, line: number): boolean {
  const ranges = hunks[file];
  if (!ranges) return false;
  for (const [start, end] of ranges) {
    if (line >= start && line <= end) return true;
  }
  return false;
}

function isPureNarration(sentence: string): boolean {
  const t = sentence.trim();
  if (!t) return true;
  if (/^If M\d+\b/.test(t)) return true;
  if (/Not verified:/i.test(t)) return false;
  if (/^Two independent lanes reported this/i.test(t)) return true;
  if (/\blanes reported this\b/i.test(t)) return true;
  if (/the verifier upheld/i.test(t)) return true;
  if (/The verifier produced no output/i.test(t)) return true;
  if (/static (?:rule|hits?).*(?:fired|upheld|inconclusive)/i.test(t)) return true;
  if (/was not in the verifier's text/i.test(t)) return true;
  if (/\bcluster\b/i.test(t) && /\b(?:id|found|merged)\b/i.test(t)) return true;
  if (/\bjob[_ ]?id\b/i.test(t)) return true;
  return false;
}

/** Strip pipeline narration from finding prose. Conservative: keep `Not verified:` lines. */
export function stripNarration(text: string): string {
  let s = text
    .replace(/\bUnconfirmed:/gi, "Not verified:")
    .replace(/\bNot confirmed here:/gi, "Not verified:");
  const parts = s.split(/(?<=[.!?])(?:\s+|$)/);
  s = parts.filter(p => !isPureNarration(p)).join(" ");
  s = s
    .replace(/\bPer the lane,?\s+/gi, "")
    .replace(/\bTwo lanes report that\s+/gi, "")
    .replace(/\bThe (?:[A-Za-z][\w-]* )?lane reports(?: that)?\s+/gi, "")
    .replace(/\bthe (?:[A-Za-z][\w-]* )?lane reports(?: that)?\s+/gi, "")
    .replace(/\s*,?\s*which is why the static rule came back inconclusive\.?/gi, ".")
    .replace(/\s*,?\s*although the two static hits were upheld\.?/gi, ".")
    .replace(/\bwere not in the verifier's text\b/gi, "were not in the reviewed excerpt")
    .replace(/\bwas not in the verifier's text\b/gi, "was not in the reviewed excerpt")
    .replace(/\bwas not supplied to the verifier\b/gi, "was not supplied")
    .replace(/\bThe static URL-secret hits\b/g, "The URL-secret hits")
    .replace(/\bthe static URL-secret hits\b/g, "the URL-secret hits");
  return s.replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function splitTrigger(body: string): { problem: string; trigger?: string } {
  const m = body.match(/\bTrigger:\s*([\s\S]+)$/i);
  if (!m || m.index == null) return { problem: body.trim() };
  const problem = body.slice(0, m.index).trim();
  const trigger = m[1]!.trim();
  return trigger ? { problem, trigger } : { problem: body.trim() };
}

function headerLine(findings: ReviewFinding[], sha: string): string {
  const n = { P0: 0, P1: 0, P2: 0, P3: 0 };
  for (const f of findings) n[f.priority]++;
  const parts = ["**open-review-bot**"];
  if (n.P0) parts.push(`${PRIORITY_DOT.P0} ${n.P0} PRIORITY-0`);
  if (n.P1) parts.push(`${PRIORITY_DOT.P1} ${n.P1} PRIORITY-1`);
  if (n.P2) parts.push(`${PRIORITY_DOT.P2} ${n.P2} PRIORITY-2`);
  if (n.P3) parts.push(`${PRIORITY_DOT.P3} ${n.P3} minor`);
  parts.push(`reviewed ${sha.slice(0, 7)}`);
  return parts.join(" · ");
}

function findingHeader(f: ReviewFinding): string {
  const parts = [
    CATEGORY_HEADER[f.category],
    `${PRIORITY_DOT[f.priority]} PRIORITY-${f.priority.slice(1)}`,
  ];
  if (f.effort) parts.push(EFFORT_HEADER[f.effort]);
  return parts.join(" | ");
}

function formatFields(f: ReviewFinding): string[] {
  const { problem, trigger } = splitTrigger(stripNarration(f.body));
  const fix = stripNarration(f.fix);
  const lines = [findingHeader(f), "", `**${f.title}**`];
  if (problem) lines.push("", `**Problem** ${problem}`);
  if (trigger) lines.push("", `**Trigger** ${trigger}`);
  if (fix) lines.push("", `**Fix** ${fix}`);
  return lines;
}

const ISSUE_SENTENCE_MAX = 400;

/**
 * Two plain-text lines per finding: ID, priority, `path:line` and why it is not inline, then `--> ` and the
 * issue (the title plus the first sentence of the problem, no fix). A code span that is just an HTML element,
 * such as `<p>…</p>`, is unwrapped to its text so the line does not carry markup.
 */
function issueEntry({ f, id, reason }: OverflowEntry): string {
  const loc = f.line == null ? f.file : `${f.file}:${f.line}`;
  const title = f.title.trim().replace(/\s+/g, " ").replace(/(?<![.!?…])[:;,]?$/, ".");
  // A code span counts as one token so a period inside `...` does not end the sentence; unwrap HTML after.
  let first = (splitTrigger(stripNarration(f.body)).problem.replace(/\s+/g, " ").match(/^(?:`[^`]*`|[^`])+?[.!?](?=\s|$)/)?.[0] ?? "")
    .replace(/\s*`<([a-zA-Z][\w-]*)[^>`]*>([^`<]*)<\/\1>`([.!?]?)/g, (_m, _tag, text: string, end: string) =>
      `: ${text.trim()}${/[.!?]$/.test(text.trim()) ? "" : end}`);
  if (first.length > ISSUE_SENTENCE_MAX) first = `${first.slice(0, ISSUE_SENTENCE_MAX - 1)}…`;
  return `${id} [${f.priority}] ${loc} (${REASON_LABEL[reason]})\n--> ${title}${first ? ` ${first}` : ""}`;
}

/** One line for the review body: how many findings are not inline and why, with counts. */
function overflowNote(overflow: OverflowEntry[], total: number, maxInline: number): string {
  const n: Record<OverflowReason, number> = { minor: 0, inline_cap: 0, outside_diff: 0, no_line: 0 };
  for (const o of overflow) n[o.reason]++;
  return `Not posted inline: ${overflow.length} of ${total} findings: ${n.minor} minor (P3 findings are never posted inline), `
    + `${n.inline_cap} over the inline cap of ${maxInline}, ${n.outside_diff} outside the diff, ${n.no_line} without a line. `
    + `They are listed after the table as entries 1–${overflow.length}, in order.`;
}

function memoryNotes(review: Review): string[] {
  const lines: string[] = [];
  const stillOpen = review.dropped.filter(d => d.reason.startsWith(DROP_STILL_OPEN_PREFIX));
  const minors = review.open_minor_findings ?? [];
  if (stillOpen.length > 0 || minors.length > 0) {
    lines.push("Still open from an earlier review:");
    const seen: Record<string, true> = {};
    for (const d of stillOpen) {
      const key = `${d.file}:${d.line ?? ""}:${d.title}`;
      seen[key] = true;
      const loc = d.line != null ? `${d.file}:${d.line}` : d.file;
      lines.push(`- ${loc} ${d.title} (${d.reason})`);
    }
    for (const m of minors) {
      const key = `${m.path}:${m.line ?? ""}:${m.title}`;
      if (seen[key]) continue;
      const loc = m.line != null ? `${m.path}:${m.line}` : m.path;
      const pr = m.first_raised_pr != null ? ` (#${m.first_raised_pr})` : "";
      lines.push(`- ${loc} ${m.title}${pr}`);
    }
  }
  let single = 0;
  let refuted = 0;
  let wontfix = 0;
  for (const d of review.dropped) {
    if (d.reason.startsWith(DROP_SINGLE_MODEL_LOW)) single++;
    else if (d.reason.startsWith(DROP_REFUTED_BEFORE)) refuted++;
    else if (d.reason.startsWith(DROP_WONTFIX_PREFIX)) wontfix++;
  }
  const bits: string[] = [];
  if (single) bits.push(`${single} single-model LOW/NIT`);
  if (refuted) bits.push(`${refuted} previously refuted`);
  if (wontfix) bits.push(`${wontfix} won't-fix`);
  if (bits.length) lines.push(`Dropped before posting: ${bits.join(", ")}.`);
  return lines;
}

/**
 * Collapsed, numbered plain-text lists after the table for findings without an inline comment. Each list
 * names the exact entry range it holds out of the total; lines that do not fit spill into follow-up
 * comments. Entries are never split or shortened to fit.
 */
function appendIssueList(
  summary: string,
  extras: ExtraSummaryComment[],
  overflow: OverflowEntry[],
  reviewRef: string,
  max: number,
): { summary: string; extras: ExtraSummaryComment[] } {
  if (!overflow.length) return { summary, extras };
  const items = overflow.map(issueEntry);
  const total = items.length;
  // The fence must be longer than any backtick run in the text it wraps.
  const fence = "`".repeat(Math.max(3, ...items.flatMap(l => (l.match(/`+/g) ?? []).map(run => run.length + 1))));
  const open = (a: number, b: number) =>
    `\n\n<details><summary>Findings without an inline comment: entries ${a}–${b} of ${total}</summary>\n\n${fence}text\n`;
  const close = `\n${fence}\n\n</details>`;
  const messages = [summary, ...extras.map(e => e.body)];
  const kinds: ExtraCommentKind[] = extras.map(e => e.kind);
  let last = messages.length - 1;
  let fresh = false;
  let start = 0;
  let body = "";
  let i = 0;
  while (i < total) {
    const next = body ? `${body}\n\n${items[i]}` : items[i]!;
    if (messages[last]!.length + open(start + 1, i + 1).length + next.length + close.length <= max) {
      body = next;
      i++;
      continue;
    }
    if (body) messages[last] += open(start + 1, i) + body + close;
    else if (fresh) throw new Error(`finding ${overflow[i]!.id} does not fit in one ${max}-character comment`);
    messages.push(`**open-review-bot findings without an inline comment (continued)** · ${reviewRef}`);
    kinds.push("details");
    last++;
    fresh = true;
    start = i;
    body = "";
  }
  messages[last] += open(start + 1, total) + body + close;
  return { summary: messages[0]!, extras: messages.slice(1).map((body, i) => ({ kind: kinds[i]!, body })) };
}

function truncateTitle(title: string): string {
  const t = title.trim();
  return t.length <= TITLE_MAX ? t : `${t.slice(0, TITLE_MAX - 1)}…`;
}

function shortPath(file: string, uniqueFiles: string[]): string {
  const segs = file.split("/").filter(Boolean);
  const base = segs.at(-1) ?? file;
  let collisions = 0;
  for (const f of uniqueFiles) {
    const b = f.split("/").filter(Boolean).at(-1) ?? f;
    if (b === base) collisions++;
  }
  if (collisions > 1 && segs.length >= 2) return segs.slice(-2).join("/");
  return base;
}

function locationLink(f: ReviewFinding, short: string, repo: string, sha: string): string {
  const label = f.line == null ? short : `${short}:${f.line}`;
  const encoded = f.file.split("/").map(encodeURIComponent).join("/");
  const url = `https://github.com/${repo}/blob/${sha}/${encoded}${f.line != null ? `#L${f.line}` : ""}`;
  return `[${escapeCell(label)}](${url})`;
}

function locationPlain(f: ReviewFinding, short: string): string {
  const label = f.line == null ? short : `${short}:${f.line}`;
  return `\`${escapeCell(label)}\``;
}

function tableContinuedTitle(i: number, t: number, reviewRef: string): string {
  return `**open-review-bot findings (continued ${i}/${t})** · ${reviewRef}`;
}

function composeTableComments(
  countLine: string,
  rows: string[],
  reviewRef: string,
  max: number,
): { summary: string; extras: ExtraSummaryComment[] } {
  if (!rows.length) {
    return { summary: `${countLine}\n\n_No findings._`, extras: [] };
  }

  const firstPrefix = `${countLine}\n\n${TABLE_HEADER}\n`;
  const contHeaderBudget = tableContinuedTitle(99, 99, reviewRef).length + 2 + TABLE_HEADER.length + 1;

  const contRoom = max - contHeaderBudget;
  const firstRoom = max - firstPrefix.length;
  const groups: string[][] = [];
  let cur: string[] = [];
  let curLen = 0;
  let room = firstRoom;

  for (const row of rows) {
    const sep = cur.length === 0 ? 0 : 1;
    if (cur.length > 0 && curLen + sep + row.length > room) {
      groups.push(cur);
      cur = [];
      curLen = 0;
      room = contRoom;
    }
    if (cur.length === 0) {
      cur = [row];
      curLen = row.length;
    } else {
      cur.push(row);
      curLen += sep + row.length;
    }
  }
  if (cur.length) groups.push(cur);

  const t = groups.length;
  const extras: ExtraSummaryComment[] = [];
  for (let i = 1; i < t; i++) {
    extras.push({
      kind: "table",
      body: `${tableContinuedTitle(i + 1, t, reviewRef)}\n\n${TABLE_HEADER}\n${groups[i]!.join("\n")}`,
    });
  }
  const firstParts = [countLine, "", `${TABLE_HEADER}\n${groups[0]!.join("\n")}`];
  return { summary: firstParts.join("\n"), extras };
}

export interface PostPlanOptions {
  /**
   * 0-based positions in `review.findings` to leave out of this publication (findings already posted on the PR).
   * Remaining findings keep the IDs of their original positions.
   */
  omit?: ReadonlySet<number>;
  /** Per-comment character cap; tests only. Production always uses COMMENT_MAX. */
  commentMax?: number;
  /** Errors from the static-check stage (from `static.json`); surfaced as a warning when non-empty. */
  staticErrors?: readonly string[];
}

export function buildPostPlan(
  review: Review,
  manifest: Manifest,
  hunks: DiffHunks,
  triage?: TriageResult,
  { omit, commentMax = COMMENT_MAX, staticErrors }: PostPlanOptions = {},
): PostPlan {
  const commitSha = manifest.head_sha;
  // IDs come from the full review, before anything is left out, so they match the stored result.
  const total = review.findings.length;
  const ordered = review.findings
    .map((f, i) => ({ f, i, id: findingId(i + 1) }))
    .filter(({ i }) => !omit?.has(i))
    .sort((a, b) => PRIORITY_RANK[a.f.priority] - PRIORITY_RANK[b.f.priority] || a.i - b.i);
  const published = ordered.map(({ f }) => f);
  const omitted = total - ordered.length;
  const reviewRef = `review \`${review.job_id}\` at \`${commitSha}\``;

  const inline: InlineComment[] = [];
  const overflow: OverflowEntry[] = [];

  for (const { f, id } of ordered) {
    const reason: OverflowReason | null = f.priority === "P3" ? "minor"
      : f.line == null ? "no_line"
      : !inHunk(hunks, f.file, f.line) ? "outside_diff"
      : inline.length >= manifest.max_inline ? "inline_cap"
      : null;
    if (reason) {
      overflow.push({ f, id, reason });
      continue;
    }
    inline.push({
      path: f.file,
      line: f.line!,
      side: "RIGHT",
      commit_id: commitSha,
      body: [...formatFields(f), "", `\`${id}\` · ${reviewRef}`].join("\n"),
    });
  }
  const summaryOnly = overflow.map(o => o.f);
  const reducedCoverage = reducedCoverageLine(review, manifest);
  const staticSkipped = staticSkippedLine(staticErrors, manifest);

  if (triage?.shape === "skip" && review.findings.length === 0) {
    return {
      summaryMarkdown: [headerLine(review.findings, commitSha), reducedCoverage, staticSkipped, ...memoryNotes(review), "", `**No review needed.** ${skipReason(triage)} open-review-bot approves this PR.`].filter(Boolean).join("\n"),
      extraComments: [],
      inline,
      summaryOnly,
      commitSha,
      event: "APPROVE",
    };
  }
  const uniqueFiles = [...new Set(ordered.map(({ f }) => f.file))];
  const countLine = [
    headerLine(published, commitSha),
    ...(reducedCoverage ? [reducedCoverage] : []),
    ...(staticSkipped ? [staticSkipped] : []),
    ...(triage ? [triageSummary(triage)] : []),
    ...memoryNotes(review),
    ...(total ? [`Finding IDs ${findingId(1)}–${findingId(total)} are positions in ${reviewRef}; they do not identify findings in any other review.`] : []),
    ...(omitted ? [`${omitted} of ${total} findings were already posted on this PR and are left out here; their IDs are skipped.`] : []),
    ...(overflow.length ? [overflowNote(overflow, ordered.length, manifest.max_inline)] : []),
  ].join("\n");
  const tableRows = (linked: boolean) =>
    ordered.map(({ f, id }) => {
      const short = shortPath(f.file, uniqueFiles);
      const title = escapeCell(truncateTitle(f.title));
      const loc = linked ? locationLink(f, short, manifest.repo, commitSha) : locationPlain(f, short);
      return `| ${PRIORITY_DOT[f.priority]} | ${id} | ${title} | ${loc} |`;
    });

  const linked = composeTableComments(countLine, tableRows(true), reviewRef, commentMax);
  const table = linked.extras.length
    ? composeTableComments(countLine, tableRows(false), reviewRef, commentMax)
    : linked;
  const posted = appendIssueList(table.summary, table.extras, overflow, reviewRef, commentMax);
  return {
    summaryMarkdown: posted.summary,
    extraComments: posted.extras,
    inline,
    summaryOnly,
    commitSha,
    event: "COMMENT",
  };
}

function skipReason(triage: TriageResult): string {
  const { generated, lockfile, docs } = triage.facts.files;
  const parts = [
    generated ? `${generated} generated` : "",
    lockfile ? `${lockfile} lockfile` : "",
    docs ? `${docs} docs` : "",
  ].filter(Boolean);
  if (!parts.length) return "This PR changes no code or test files.";
  const total = generated + lockfile + docs;
  return `This PR changes no hand-written code or tests: only ${parts.join(", ")} file${total === 1 ? "" : "s"}.`;
}

function withTrailingNewline(s: string): string {
  return s.endsWith("\n") ? s : `${s}\n`;
}

export async function writePostPlan(plan: PostPlan, outDir: string): Promise<void> {
  await mkdir(outDir, { recursive: true });
  const inlineDir = join(outDir, "inline");
  await mkdir(inlineDir, { recursive: true });
  for (const name of await readdir(inlineDir)) {
    if (name.endsWith(".md")) await rm(join(inlineDir, name));
  }
  for (const name of await readdir(outDir)) {
    if (/^details-\d+\.md$/.test(name) || /^summary-\d+\.md$/.test(name)) {
      await rm(join(outDir, name));
    }
  }
  await Bun.write(join(outDir, "summary.md"), withTrailingNewline(plan.summaryMarkdown));
  let tableN = 1;
  for (const extra of plan.extraComments) {
    tableN++;
    await Bun.write(join(outDir, `summary-${tableN}.md`), withTrailingNewline(extra.body));
  }
  const records = plan.inline.map(c => ({
    path: c.path,
    line: c.line,
    side: c.side,
    commit_id: c.commit_id,
    body: c.body,
  }));
  await Bun.write(join(outDir, "inline.json"), `${JSON.stringify(records, null, 2)}\n`);
  const width = Math.max(2, String(plan.inline.length).length);
  for (let i = 0; i < plan.inline.length; i++) {
    const body = plan.inline[i]!.body;
    await Bun.write(join(inlineDir, `${String(i + 1).padStart(width, "0")}.md`), withTrailingNewline(body));
  }
}

async function loadRun(runDir: string): Promise<{ review: Review; manifest: Manifest; hunks: DiffHunks; triage?: TriageResult; staticErrors?: string[] }> {
  const result = await validateRun(runDir);
  if (!result.ok || !result.review || !result.manifest) {
    throw new Error(`invalid review: ${result.errors.join("; ")}`);
  }
  const hunks = (await Bun.file(join(runDir, "diff-hunks.json")).json()) as DiffHunks;
  const triageFile = Bun.file(join(runDir, "triage.json"));
  const triage = await triageFile.exists() ? await triageFile.json() as TriageResult : undefined;
  const staticFile = Bun.file(join(runDir, "static.json"));
  let staticErrors: string[] | undefined;
  if (await staticFile.exists()) {
    try {
      const parsed = (await staticFile.json()) as { errors?: unknown };
      if (Array.isArray(parsed.errors)) {
        staticErrors = parsed.errors.filter((e): e is string => typeof e === "string" && e.trim().length > 0);
      }
    } catch {
      // Malformed static.json should not block rendering.
    }
  }
  return { review: result.review, manifest: result.manifest, hunks, triage, staticErrors };
}

export async function renderShadow(runDir: string, _metrics?: LaneMetrics): Promise<PostPlan> {
  const { review, manifest, hunks, triage, staticErrors } = await loadRun(runDir);
  const plan = buildPostPlan(review, manifest, hunks, triage, { staticErrors });
  const parts = [plan.summaryMarkdown];
  for (const extra of plan.extraComments) {
    parts.push("", extra.body);
  }
  for (const c of plan.inline) {
    parts.push("", `## ${c.path}:${c.line}`, "", c.body);
  }
  await Bun.write(join(runDir, "review.md"), `${parts.join("\n")}\n`);
  return plan;
}

/**
 * Publication plan for the run's stored review with already-posted findings left out. It reads `review.json`
 * and writes nothing, so the run directory keeps the complete review and its rendering as evidence.
 */
export async function planPublication(runDir: string, omit: ReadonlySet<number>): Promise<PostPlan> {
  const { review, manifest, hunks, triage, staticErrors } = await loadRun(runDir);
  return buildPostPlan(review, manifest, hunks, triage, { omit, staticErrors });
}
