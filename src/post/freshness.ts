import type { Job, PullRequestInfo } from "../lib/types.ts";
import type { EnqueueInput, EnqueueResult } from "../queue/store.ts";

export type PostHeadAction = "post" | "post_and_enqueue" | "skip_and_full";

export function postHeadAction(jobSha: string, liveSha: string, ancestor: boolean): PostHeadAction {
  if (liveSha === jobSha) return "post";
  if (ancestor) return "post_and_enqueue";
  return "skip_and_full";
}

export function incrementalReviewLabel(sinceSha: string, headSha: string): string {
  return `incremental review of ${sinceSha.slice(0, 7)}..${headSha.slice(0, 7)}`;
}

export type EnqueueFn = (input: EnqueueInput) => EnqueueResult;

/** Enqueue the follow-up job after a post-time head check. Caller posts or skips first. */
export function enqueueForPostHead(
  enqueue: EnqueueFn,
  job: Pick<Job, "repo" | "pr" | "head_sha" | "base_ref" | "head_ref">,
  live: Pick<PullRequestInfo, "head_sha" | "base_sha"> & { head_ref?: string },
  action: PostHeadAction,
): EnqueueResult | null {
  // Follow-up reviews exist only for pull requests; a pre-PR job has no live head.
  if (job.pr === null) return null;
  const pr = job.pr;
  // The follow-up pins the PR's base as it is now, alongside the new head.
  const target = { repo: job.repo, pr, head_sha: live.head_sha, base_sha: live.base_sha, base_ref: job.base_ref, head_ref: live.head_ref ?? job.head_ref };
  if (action === "post_and_enqueue") return enqueue({ ...target, since_sha: job.head_sha });
  if (action === "skip_and_full") return enqueue(target);
  return null;
}
