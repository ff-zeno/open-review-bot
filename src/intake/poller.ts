import type { CommitComparison, IssueComment, TriggerComment } from "../github/client.ts";
import { mirrorDir } from "../lib/config.ts";
import type { GlobalConfig, Job, JobState, PullRequestInfo, RepoConfig } from "../lib/types.ts";
import type { EnqueueInput, EnqueueResult, StoredResult } from "../queue/store.ts";
import { reviewStatusSummary } from "../post/status.ts";
import { checkStaleReview, type StaleReviewGitHub, type StaleReviewLocal } from "../stale/index.ts";
import { isTriggerAuthor, mentionHandles, parseMention } from "./mention.ts";
import { reportUrl } from "../report/model.ts";

export type { TriggerComment };

const staleHeadCache = new WeakMap<object, Map<string, string>>();

export type PollerGitHub = {
  listOpenPulls(repo: string): Promise<PullRequestInfo[]>;
  isAncestor?(repo: string, ancestor: string, descendant: string): Promise<boolean>;
  compareCommits?(repo: string, ancestor: string, descendant: string): Promise<CommitComparison>;
  listIssueComments?(repo: string, pr: number): Promise<IssueComment[]>;
  createIssueComment?(repo: string, pr: number, body: string): Promise<{ id: number }>;
  updateIssueComment?(repo: string, commentId: number, body: string): Promise<void>;
  updatePullReviewComment?(repo: string, commentId: number, body: string): Promise<void>;
  createCommitStatus?(repo: string, sha: string, state: "pending" | "success" | "failure" | "error", description: string): Promise<void>;
  listTriggerComments?(repo: string, since: string): Promise<TriggerComment[]>;
  reactEyes?(repo: string, commentKey: string): Promise<void>;
  replyToTrigger?(repo: string, pr: number, commentKey: string, body: string): Promise<{ id: number }>;
  botLogin?(): Promise<string>;
};

/** What an accepted mention did to the queue; `null` from `applyMention` means nothing changed. */
export type MentionOutcome =
  | { kind: "enqueued"; job: Job }
  | { kind: "retried"; job: Job; previous: JobState }
  | { kind: "upgraded"; job: Job }
  | { kind: "rerun"; job: Job }
  | { kind: "reused"; job: Job };

export type PollerQueue = {
  enqueue(input: EnqueueInput): EnqueueResult;
  enqueueRerun(input: EnqueueInput): EnqueueResult;
  findReusableReview(repository: string, headSha: string): Job | undefined;
  hasPrJob(repo: string, pr: number): boolean;
  lastReviewedSha(repo: string, pr: number): string | null;
  completedReviewHeads?(repo: string, pr: number, baseRef?: string): string[];
  jobBySha(repo: string, pr: number, headSha: string): Job | null;
  resultFor?(id: string): StoredResult | null;
  markCommentSeen(repo: string, key: string): boolean;
  commentsSince(repo: string): string | null;
  setCommentsSince(repo: string, iso: string): void;
  clearQueuedSinceSha(id: string, force_full?: boolean, requested_by?: string | null): Job;
  requeue(id: string, since_sha: string | null, force_full?: boolean, requested_by?: string | null): Job;
  setAckComment?(id: string, ack: { id: number; kind: "issue" | "review"; body: string }): void;
};

export type PollerDeps = {
  cfg: Pick<GlobalConfig, "poll_interval_s"> & {
    review_since?: string | null;
    stale_review?: GlobalConfig["stale_review"];
    work_dir?: string;
    /** Automatic new-PR review; false/omitted means only mentions enqueue. */
    auto_review?: boolean;
    mention_handle?: string;
    mode?: "shadow" | "live";
    http?: Pick<NonNullable<GlobalConfig["http"]>, "public_origin"> | null;
  };
  repos: Map<string, RepoConfig>;
  gh: PollerGitHub;
  queue: PollerQueue;
  now: () => Date;
  /**
   * Process start. Auto-review cutoff when `review_since` is unset, and the first
   * comment-poll cursor so historical mentions are not replayed.
   */
  startedAt?: Date;
  log?: (msg: string) => void;
};

export type PollCounts = {
  repos: number;
  open_pulls: number;
  enqueued: number;
  skipped_draft: number;
  skipped_base: number;
  skipped_old: number;
  skipped_duplicate: number;
  superseded: number;
  mentions_enqueued: number;
  mentions_ignored: number;
};

export async function pollOnce(deps: PollerDeps): Promise<PollCounts> {
  const now = deps.now();
  const cutoff = reviewCutoffMs(deps, now);
  const counts: PollCounts = {
    repos: 0,
    open_pulls: 0,
    enqueued: 0,
    skipped_draft: 0,
    skipped_base: 0,
    skipped_old: 0,
    skipped_duplicate: 0,
    superseded: 0,
    mentions_enqueued: 0,
    mentions_ignored: 0,
  };
  for (const [name, repo] of deps.repos) {
    counts.repos++;
    const pulls = await deps.gh.listOpenPulls(name);
    counts.open_pulls += pulls.length;
    const bases: Record<string, true> = {};
    for (const b of repo.base_branches) bases[b] = true;
    const openByNumber = new Map<number, PullRequestInfo>();
    for (const pr of pulls) openByNumber.set(pr.number, pr);
    // Stale-review markers and commit statuses are GitHub writes; shadow mode never posts them.
    if (deps.cfg.mode === "live" && hasStaleReviewApi(deps.gh)) {
      await checkStalePulls(deps, name, repo, pulls, deps.gh);
    }

    // Automatic review spends without an explicit request; it runs only when configured on.
    for (const pr of deps.cfg.auto_review === true ? pulls : []) {
      if (pr.draft) {
        counts.skipped_draft++;
        continue;
      }
      if (!bases[pr.base_ref]) {
        counts.skipped_base++;
        continue;
      }
      if (!isNewPr(pr, cutoff)) {
        counts.skipped_old++;
        continue;
      }
      if (deps.queue.hasPrJob(name, pr.number)) {
        counts.skipped_duplicate++;
        continue;
      }
      const result = deps.queue.enqueue({
        repo: name,
        pr: pr.number,
        head_sha: pr.head_sha,
        base_sha: pr.base_sha,
        base_ref: pr.base_ref,
        head_ref: pr.head_ref,
        title: pr.title,
        since_sha: null,
      });
      if (result.inserted) {
        counts.enqueued++;
        counts.superseded += result.superseded;
      } else {
        counts.skipped_duplicate++;
      }
    }

    await processMentions(deps, name, openByNumber, now, counts);
  }
  return counts;
}

async function checkStalePulls(
  deps: PollerDeps,
  repository: string,
  repo: RepoConfig,
  pulls: readonly PullRequestInfo[],
  gh: PollerGitHub & StaleReviewGitHub,
): Promise<void> {
  const thresholds = deps.cfg.stale_review ?? { max_commits: 3, max_lines: 100 };
  const mentionHandle = deps.cfg.mention_handle ?? "open-review-bot";
  let cache = staleHeadCache.get(deps.queue);
  if (!cache) {
    cache = new Map();
    staleHeadCache.set(deps.queue, cache);
  }
  for (const pr of pulls) {
    if (!repo.base_branches.includes(pr.base_ref)) continue;
    const cacheKey = `${repository}#${pr.number}`;
    const cacheValue = `${pr.head_sha}:${thresholds.max_commits}:${thresholds.max_lines}:${deps.cfg.work_dir ?? ""}:${mentionHandle}`;
    if (cache.get(cacheKey) === cacheValue) continue;
    const reviewedHeads = deps.queue.completedReviewHeads?.(repository, pr.number, pr.base_ref)
      ?? [deps.queue.lastReviewedSha(repository, pr.number)].filter((sha): sha is string => Boolean(sha));
    const local: StaleReviewLocal | undefined = deps.cfg.work_dir
      ? { gitDir: mirrorDir({ work_dir: deps.cfg.work_dir }, repository), baseSha: pr.base_sha, baseRef: pr.base_ref }
      : undefined;
    const baselinePassed = deps.queue.resultFor
      ? (baselineSha: string): boolean | undefined => {
          const job = deps.queue.jobBySha(repository, pr.number, baselineSha) ?? deps.queue.findReusableReview(repository, baselineSha);
          if (!job) return undefined;
          const stored = deps.queue.resultFor!(job.id);
          if (!stored) return false;
          return reviewStatusSummary(stored.review).state === "success";
        }
      : undefined;
    const baseOpts = {
      gh,
      repo: repository,
      repoConfig: repo,
      pr: pr.number,
      baseRef: pr.base_ref,
      baseSha: pr.base_sha,
      headSha: pr.head_sha,
      reviewedHeads,
      maxCommits: thresholds.max_commits,
      maxLines: thresholds.max_lines,
      log: deps.log,
      mentionHandle,
      baselinePassed,
    };
    let result = await checkStaleReview({ ...baseOpts, local });
    if (!result.checked && local && typeof gh.isAncestor === "function" && typeof gh.compareCommits === "function") {
      result = await checkStaleReview(baseOpts);
    }
    if (result.checked) cache.set(cacheKey, cacheValue);
  }
}

function hasStaleReviewApi(gh: PollerGitHub): gh is PollerGitHub & StaleReviewGitHub {
  return typeof gh.listIssueComments === "function"
    && typeof gh.createIssueComment === "function"
    && typeof gh.updateIssueComment === "function"
    && typeof gh.createCommitStatus === "function";
}

/** Polls until aborted. A failed poll is reported and retried next interval; it never stops the loop. */
export async function runPoller(deps: PollerDeps, signal: AbortSignal, onError: (e: Error) => void): Promise<void> {
  const started = { ...deps, startedAt: deps.startedAt ?? deps.now() };
  while (!signal.aborted) {
    try {
      await pollOnce(started);
    } catch (e) {
      onError(e instanceof Error ? e : new Error(String(e)));
    }
    await delay(deps.cfg.poll_interval_s * 1000, signal);
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const t = setTimeout(resolve, ms);
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(t);
      resolve();
    },
    { once: true },
  );
  return promise;
}

function reviewCutoffMs(deps: PollerDeps, now: Date): number {
  if (deps.cfg.review_since) {
    const t = Date.parse(deps.cfg.review_since);
    if (Number.isFinite(t)) return t;
  }
  return (deps.startedAt ?? now).getTime();
}

function isNewPr(pr: PullRequestInfo, cutoff: number): boolean {
  const opened = Date.parse(pr.created_at);
  return Number.isFinite(opened) && opened >= cutoff;
}

async function processMentions(
  deps: PollerDeps,
  repo: string,
  openByNumber: Map<number, PullRequestInfo>,
  now: Date,
  counts: PollCounts,
): Promise<void> {
  if (!deps.gh.listTriggerComments) return;
  const pollStart = now.toISOString();
  const since = deps.queue.commentsSince(repo) ?? (deps.startedAt ?? now).toISOString();
  let comments: TriggerComment[];
  try {
    comments = await deps.gh.listTriggerComments(repo, since);
  } catch (e) {
    deps.log?.(`mentions ${repo}: ${(e as Error).message}`);
    return;
  }

  let botLogin: string | null = null;
  if (deps.gh.botLogin) {
    try {
      botLogin = await deps.gh.botLogin();
    } catch (e) {
      deps.log?.(`bot login ${repo}: ${(e as Error).message}`);
    }
  }
  const mentionHandle = deps.cfg.mention_handle ?? "open-review-bot";
  const handles = mentionHandles(mentionHandle, botLogin);
  const live = deps.cfg.mode === "live";

  for (const c of comments) {
    const kind = parseMention(c.body, handles);
    if (!kind) continue;
    if (!deps.queue.markCommentSeen(repo, c.key)) continue;

    if (!isTriggerAuthor({ ...c, botLogin })) {
      counts.mentions_ignored++;
      continue;
    }
    const pr = openByNumber.get(c.pr);
    if (!pr) {
      counts.mentions_ignored++;
      continue;
    }

    const last = deps.queue.lastReviewedSha(repo, pr.number);
    let since_sha: string | null = null;
    if (kind === "review" && last) {
      const ancestor = last === pr.head_sha || (deps.gh.isAncestor ? await deps.gh.isAncestor(repo, last, pr.head_sha) : false);
      since_sha = ancestor ? last : null;
    }

    let outcome: MentionOutcome | null;
    try {
      outcome = applyMention(deps.queue, pr, since_sha, kind !== "review", c.user, kind === "force");
    } catch (e) {
      // One bad mention must not stop the rest of this repository's comments or the other repositories.
      deps.log?.(`mention ${c.key}: ${(e as Error).message}`);
      outcome = null;
    }
    if (!outcome) {
      counts.mentions_ignored++;
      continue;
    }
    counts.mentions_enqueued++;
    if (live) {
      // The job is already durable; acknowledgement is best effort and never stops the remaining comments.
      if (deps.gh.reactEyes) {
        try {
          await deps.gh.reactEyes(repo, c.key);
        } catch (e) {
          deps.log?.(`react ${c.key}: ${(e as Error).message}`);
        }
      }
      if (deps.gh.replyToTrigger) {
        try {
          const body = acknowledgement(outcome, deps.cfg.http?.public_origin, mentionHandle);
          const key = c.reply_key ?? c.key;
          const posted = await deps.gh.replyToTrigger(repo, pr.number, key, body);
          deps.queue.setAckComment?.(outcome.job.id, {
            id: posted.id,
            kind: key.startsWith("review:") ? "review" : "issue",
            body,
          });
        } catch (e) {
          deps.log?.(`reply ${c.key}: ${(e as Error).message}`);
        }
      }
    } else {
      deps.log?.(`mention ${c.key}: ${outcome.kind} ${pr.repo}#${pr.number} ${kind} (shadow, no reaction or reply)`);
    }
  }

  deps.queue.setCommentsSince(repo, pollStart);
}

/** Acknowledge new work or link to reusable evidence without claiming a queued run has started. */
function acknowledgement(outcome: MentionOutcome, origin = "", handle = "open-review-bot"): string {
  const j = outcome.job;
  const sha = `\`${j.head_sha.slice(0, 7)}\``;
  // A full request always clears since_sha, so since_sha alone tells the two kinds apart.
  const what = j.since_sha ? `An incremental review (changes since \`${j.since_sha.slice(0, 7)}\`)` : "A full review";
  // Packets (and therefore estimate.json) do not exist at enqueue. Finder estimates are written
  // after prepare and surfaced through queue.setStage / onStage, not this first reply.
  switch (outcome.kind) {
    case "enqueued":
      return `${what} of ${sha} is queued. It has not started yet.`;
    case "reused":
      return `A review of ${sha} already exists (${j.state}); reusing [the existing review](${reportUrl(origin, j.id)}). Use \`@${handle.trim().replace(/^@/, "")} full review --force\` to request a new run.`;
    case "retried":
      return `The previous review of ${sha} did not complete (${outcome.previous}). ${what} of ${sha} is queued again and has not started yet.`;
    case "upgraded":
      return `A review of ${sha} was already queued; it will now run as a full review. It has not started yet.`;
    case "rerun":
      return `A new full review of ${sha} is queued and has not started yet. Any earlier review stays as it is.`;
  }
}

function applyMention(queue: PollerQueue, pr: PullRequestInfo, since_sha: string | null, full: boolean, requested_by: string, force = false): MentionOutcome | null {
  const reusable = !force && queue.findReusableReview(pr.repo, pr.head_sha);
  if (reusable) {
    if (full && reusable.kind === "pull_request" && reusable.pr === pr.number && reusable.state === "queued" && !reusable.force_full) {
      return { kind: "upgraded", job: queue.clearQueuedSinceSha(reusable.id, true, requested_by) };
    }
    return { kind: "reused", job: reusable };
  }
  const existing = queue.jobBySha(pr.repo, pr.number, pr.head_sha);
  if (!force && existing && (existing.state === "failed" || existing.state === "skipped" || existing.state === "unavailable")) {
    return { kind: "retried", job: queue.requeue(existing.id, full ? null : since_sha, full, requested_by), previous: existing.state };
  }
  const { job, inserted } = queue.enqueue({
    repo: pr.repo, pr: pr.number, head_sha: pr.head_sha, base_sha: pr.base_sha,
    base_ref: pr.base_ref, head_ref: pr.head_ref, title: pr.title, since_sha: full ? null : since_sha,
    force_full: full, requested_by, force,
  });
  return { kind: inserted ? (force ? "rerun" : "enqueued") : "reused", job };
}
