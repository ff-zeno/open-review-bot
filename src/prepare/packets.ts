import type { CheckSummary, Job, PullRequestInfo } from "../lib/types.ts";
import { wrapUntrusted } from "./egress.ts";
import type { ChangedFile } from "./diff.ts";

export interface OmittedFile {
  path: string;
  reason: string;
}

export function renderPrMd(pr: PullRequestInfo, checks: CheckSummary[]): string {
  const lines = [
    `# PR ${pr.number}`,
    "",
    `- repo: ${pr.repo}`,
    `- author: ${pr.author}`,
    `- draft: ${pr.draft}`,
    `- base_ref: ${pr.base_ref}`,
    `- head_sha: ${pr.head_sha}`,
    `- url: ${pr.html_url}`,
    `- updated_at: ${pr.updated_at}`,
    "",
    "## Title",
    wrapUntrusted(pr.title),
    "",
    "## Body",
    wrapUntrusted(pr.body),
    "",
    renderCi(checks),
    "",
  ];
  return lines.join("\n");
}

/** Pre-PR change description: no pull request exists, so only the submitted title is context. */
export function renderPrePrMd(job: Pick<Job, "repo" | "head_sha" | "base_sha" | "base_ref" | "title">): string {
  return [
    "# Pre-PR change",
    "",
    `- repo: ${job.repo}`,
    `- base_ref: ${job.base_ref}`,
    `- base_sha: ${job.base_sha}`,
    `- head_sha: ${job.head_sha}`,
    "",
    "## Title",
    wrapUntrusted(job.title ?? ""),
    "",
    "## CI",
    "(not available before a pull request exists)",
    "",
  ].join("\n");
}

function renderCi(checks: CheckSummary[]): string {
  if (checks.length === 0) return "## CI\n(none)";
  const lines = ["## CI"];
  for (const c of checks) {
    lines.push(`- \`${c.name}\` status=${c.status} conclusion=${c.conclusion ?? "null"}`);
    for (const a of c.annotations) {
      const loc = a.line == null ? a.path : `${a.path}:${a.line}`;
      lines.push(`  - ${a.level} ${loc}`);
      lines.push(wrapUntrusted(a.message));
    }
  }
  return lines.join("\n");
}

export function renderPacket(opts: {
  repo: string;
  pr: number | null;
  baseSha: string;
  headSha: string;
  laneId: string;
  files: ChangedFile[];
  patch: string;
  checks: CheckSummary[];
  omitted: OmittedFile[];
}): string {
  const fileLines =
    opts.files.length === 0
      ? ["(none)"]
      : opts.files.map(f => `- \`${f.path}\` ${f.status} +${f.added} -${f.deleted}`);
  const omitLines =
    opts.omitted.length === 0
      ? ["(none)"]
      : opts.omitted.map(o => `- \`${o.path}\` — ${o.reason}`);
  const parts = [
    `# Packet ${opts.laneId}`,
    "",
    `- repo: ${opts.repo}`,
    opts.pr === null ? "- pr: none (pre-PR review)" : `- pr: ${opts.pr}`,
    `- base_sha: ${opts.baseSha}`,
    `- head_sha: ${opts.headSha}`,
    `- lane: ${opts.laneId}`,
    "",
    "## Changed files",
    ...fileLines,
    "",
    renderCi(opts.checks),
    "",
    "## Diff",
    wrapUntrusted(opts.patch.length === 0 ? "(empty)" : opts.patch),
    "",
  ];
  parts.push("## Omitted", ...omitLines, "");
  return parts.join("\n");
}
