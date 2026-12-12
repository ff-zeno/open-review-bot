import { existsSync } from "node:fs";
import { join } from "node:path";
import { GitHubError } from "../github/auth.ts";
import { ROOT } from "../lib/config.ts";
import { redactWithGitleaks } from "../prepare/egress.ts";
import type { DiffHunks, Manifest, Review } from "../lib/types.ts";
import type { InlineComment, PostPlan, ReviewEvent } from "./render.ts";
import type { TriageResult } from "../triage/index.ts";

export type CreateReviewComment = {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
};

export type CreateReviewInput = {
  commit_id: string;
  body: string;
  event: ReviewEvent;
  comments: CreateReviewComment[];
};

export type LiveGitHub = {
  createPullReview(repo: string, pr: number, input: CreateReviewInput): Promise<{ id: number }>;
  listReviewCommentIds(repo: string, pr: number, reviewId: number): Promise<number[]>;
  createIssueComment(repo: string, pr: number, body: string): Promise<{ id: number }>;
};

export type PostedIds = {
  review_id: number;
  commit_sha: string;
  inline_comment_ids: number[];
  extra_comment_ids: number[];
  completion_comment_id: number;
};

/**
 * `bytes` is exact for calls whose body is fully known before posting. The completion comment carries
 * GitHub-assigned ids, so its `bytes` is a lower bound (`exact: false`).
 */
export type PlannedCall = {
  method: "POST";
  path: string;
  bytes: number;
  exact: boolean;
};

export const COMPLETION_MARKER = "open-review-bot:complete:v1";

/** Machine-readable proof that every part of one review was published. Consumers must not rely on field order. */
export type CompletionRecord = {
  repository: string;
  pull_request: number;
  head_sha: string;
  review_id: number;
  inline_comment_ids: number[];
  extra_comment_ids: number[];
};

/** Raised when the review was posted but its publication cannot be certified complete. */
export class PublicationIncompleteError extends Error {}

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function completionCommentBody(record: CompletionRecord): string {
  // Copy field by field so the marker carries exactly the contract fields, never extra properties of `record`.
  const json = JSON.stringify({
    repository: record.repository,
    pull_request: record.pull_request,
    head_sha: record.head_sha,
    review_id: record.review_id,
    inline_comment_ids: record.inline_comment_ids,
    extra_comment_ids: record.extra_comment_ids,
  });
  return `open-review-bot finished publishing its review of \`${record.head_sha}\`.\n\n<!-- ${COMPLETION_MARKER} ${json} -->\n`;
}

export function reviewPayload(plan: PostPlan): CreateReviewInput {
  return {
    commit_id: plan.commitSha,
    body: plan.summaryMarkdown,
    event: plan.event,
    comments: plan.inline.map(c => ({ path: c.path, line: c.line, side: c.side, body: c.body })),
  };
}

export function planLiveCalls(repo: string, pr: number, plan: PostPlan): PlannedCall[] {
  const calls: PlannedCall[] = [
    {
      method: "POST",
      path: `/repos/${repo}/pulls/${pr}/reviews`,
      bytes: Buffer.byteLength(JSON.stringify(reviewPayload(plan))),
      exact: true,
    },
  ];
  for (const extra of plan.extraComments) {
    calls.push({
      method: "POST",
      path: `/repos/${repo}/issues/${pr}/comments`,
      bytes: Buffer.byteLength(JSON.stringify({ body: extra.body })),
      exact: true,
    });
  }
  // Ids are unknown until GitHub assigns them; one-digit ids and empty arrays give the smallest possible body.
  const floor = completionCommentBody({
    repository: repo,
    pull_request: pr,
    head_sha: plan.commitSha,
    review_id: 0,
    inline_comment_ids: [],
    extra_comment_ids: [],
  });
  calls.push({
    method: "POST",
    path: `/repos/${repo}/issues/${pr}/comments`,
    bytes: Buffer.byteLength(JSON.stringify({ body: floor })),
    exact: false,
  });
  return calls;
}

/** Comments named in a 422 body; if GitHub names none, every inline comment is offending. */
export function offendingInline(inline: InlineComment[], errorBody: string): InlineComment[] {
  if (inline.length === 0) return [];
  const named = inline.filter(c => errorBody.includes(c.path));
  return named.length > 0 ? named : inline.slice();
}

export function appendMovedToSummary(summary: string, moved: InlineComment[]): string {
  if (moved.length === 0) return summary;
  const blocks = moved.map(c => `### ${c.path}:${c.line}\n\n${c.body}`);
  return `${summary.replace(/\n+$/, "")}\n\n${blocks.join("\n\n")}\n`;
}

export type OutboundRedactor = (text: string) => Promise<string>;

export type PostLiveOptions = {
  redact?: OutboundRedactor;
  gitleaksConfigPath?: string | null;
};

const PEM_PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_PRIVATE_KEY_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;

const FALLBACK_SECRET_PATTERNS: Array<[RegExp, string]> = [
  [PEM_PRIVATE_KEY_BLOCK_RE, "[REDACTED:private-key-pem]"],
  [PEM_PRIVATE_KEY_HEADER_RE, "[REDACTED:private-key-pem]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED:aws-access-token]"],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED:anthropic-api-key]"],
  [/\b(?:sk-proj-|sk-or-v1-|xai-)[A-Za-z0-9_-]{20,}\b/g, "[REDACTED:openai-or-xai-key]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED:github-pat]"],
  [/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, "[REDACTED:slack-token]"],
];

export function redactOutboundFallback(text: string): string {
  let out = text;
  for (const [pattern, replacement] of FALLBACK_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

async function defaultOutboundRedact(text: string, configPath?: string | null): Promise<string> {
  if (!text) return text;
  const preStripped = text.replace(PEM_PRIVATE_KEY_BLOCK_RE, "[REDACTED:private-key-pem]");
  const resolvedConfig =
    configPath !== undefined
      ? configPath
      : existsSync(join(ROOT, ".gitleaks.toml"))
        ? join(ROOT, ".gitleaks.toml")
        : null;
  try {
    const res = await redactWithGitleaks(preStripped, resolvedConfig);
    return res.content.replace(PEM_PRIVATE_KEY_BLOCK_RE, "[REDACTED:private-key-pem]");
  } catch (err) {
    if ((err as Error).message.includes("gitleaks binary not found")) {
      return redactOutboundFallback(preStripped);
    }
    throw err;
  }
}

async function redactPostPlan(plan: PostPlan, opts?: PostLiveOptions): Promise<PostPlan> {
  const segments = [
    plan.summaryMarkdown,
    ...plan.inline.map(c => c.body),
    ...plan.extraComments.map(e => e.body),
  ];
  if (segments.every(s => s.length === 0)) return plan;

  const redactFn: OutboundRedactor = opts?.redact ?? (text => defaultOutboundRedact(text, opts?.gitleaksConfigPath));
  let boundary = `\n---ORB-REDACT-BOUNDARY-${crypto.randomUUID()}---\n`;
  while (segments.some(s => s.includes(boundary))) {
    boundary = `\n---ORB-REDACT-BOUNDARY-${crypto.randomUUID()}---\n`;
  }
  const redactedJoined = await redactFn(segments.join(boundary));
  const parts = redactedJoined.split(boundary);
  if (parts.length !== segments.length) {
    const summaryMarkdown = plan.summaryMarkdown ? await redactFn(plan.summaryMarkdown) : plan.summaryMarkdown;
    const inline = await Promise.all(
      plan.inline.map(async c => ({ ...c, body: c.body ? await redactFn(c.body) : c.body })),
    );
    const extraComments = await Promise.all(
      plan.extraComments.map(async e => ({ ...e, body: e.body ? await redactFn(e.body) : e.body })),
    );
    return { ...plan, summaryMarkdown, inline, extraComments };
  }

  const summaryMarkdown = parts[0]!;
  const inline = plan.inline.map((c, i) => ({ ...c, body: parts[1 + i]! }));
  const extraComments = plan.extraComments.map((e, i) => ({ ...e, body: parts[1 + plan.inline.length + i]! }));
  return { ...plan, summaryMarkdown, inline, extraComments };
}

/**
 * Posts the review, its overflow comments, then one completion comment. The completion comment is written only
 * when every earlier call succeeded and the review's inline comments enumerate to exactly the submitted set.
 */
export async function postLive(
  gh: LiveGitHub,
  repo: string,
  pr: number,
  plan: PostPlan,
  opts?: PostLiveOptions,
): Promise<PostedIds> {
  if (!FULL_SHA.test(plan.commitSha)) throw new Error(`refusing to post: ${plan.commitSha} is not a full commit SHA`);
  const safePlan = await redactPostPlan(plan, opts);
  let summary = safePlan.summaryMarkdown;
  let comments = safePlan.inline;
  let reviewId: number;
  try {
    reviewId = (await gh.createPullReview(repo, pr, reviewPayload({ ...safePlan, summaryMarkdown: summary, inline: comments }))).id;
  } catch (e) {
    if (!(e instanceof GitHubError) || e.status !== 422) throw e;
    const bad = offendingInline(comments, e.body);
    const badKeys = new Set(bad.map(c => `${c.path}:${c.line}:${c.body}`));
    const kept = comments.filter(c => !badKeys.has(`${c.path}:${c.line}:${c.body}`));
    summary = appendMovedToSummary(summary, bad);
    comments = kept;
    reviewId = (await gh.createPullReview(repo, pr, reviewPayload({ ...safePlan, summaryMarkdown: summary, inline: comments }))).id;
  }

  try {
    const inlineIds = await gh.listReviewCommentIds(repo, pr, reviewId);
    if (inlineIds.length !== comments.length || new Set(inlineIds).size !== inlineIds.length) {
      throw new Error(`review ${reviewId} lists ${inlineIds.length} inline comments; ${comments.length} were submitted`);
    }

    const extraIds: number[] = [];
    for (const extra of safePlan.extraComments) {
      extraIds.push((await gh.createIssueComment(repo, pr, extra.body)).id);
    }
    const completion = await gh.createIssueComment(
      repo,
      pr,
      completionCommentBody({
        repository: repo,
        pull_request: pr,
        head_sha: plan.commitSha,
        review_id: reviewId,
        inline_comment_ids: inlineIds,
        extra_comment_ids: extraIds,
      }),
    );

    return {
      review_id: reviewId,
      commit_sha: plan.commitSha,
      inline_comment_ids: inlineIds,
      extra_comment_ids: extraIds,
      completion_comment_id: completion.id,
    };
  } catch (e) {
    throw new PublicationIncompleteError(`review ${reviewId} posted but publication is incomplete: ${(e as Error).message}`, { cause: e });
  }
}

export async function loadPlanSources(runDir: string, runsRoot = join(ROOT, "work/runs")): Promise<{ review: Review; manifest: Manifest; hunks: DiffHunks; triage?: TriageResult }> {
  const reviewPath = join(runDir, "review.json");
  if (!existsSync(reviewPath)) throw new Error(`missing review.json in ${runDir}`);
  const review = (await Bun.file(reviewPath).json()) as Review;
  const directManifest = await readJsonIfPresent<Manifest>(join(runDir, "manifest.json"));
  const directHunks = await readJsonIfPresent<DiffHunks>(join(runDir, "diff-hunks.json"));
  const triage = await readJsonIfPresent<TriageResult>(join(runDir, "triage.json"));
  if (directManifest) {
    return { review, manifest: directManifest, hunks: directHunks ?? {}, triage };
  }
  const sidecar = await findSidecar(review.job_id, runDir, runsRoot);
  if (!sidecar) throw new Error(`no manifest.json for job ${review.job_id} (looked in ${runDir} and work/runs)`);
  return { review, manifest: sidecar.manifest, hunks: sidecar.hunks ?? directHunks ?? {}, triage };
}

async function readJsonIfPresent<T>(path: string): Promise<T | undefined> {
  if (!existsSync(path)) return undefined;
  return (await Bun.file(path).json()) as T;
}

async function findSidecar(
  jobId: string,
  skipDir: string,
  runsRoot: string,
): Promise<{ manifest: Manifest; hunks?: DiffHunks } | undefined> {
  const dir = join(runsRoot, jobId);
  if (dir === skipDir) return undefined;
  const manifest = await readJsonIfPresent<Manifest>(join(dir, "manifest.json"));
  if (!manifest || manifest.job_id !== jobId) return undefined;
  const hunks = await readJsonIfPresent<DiffHunks>(join(dir, "diff-hunks.json"));
  return { manifest, hunks };
}
