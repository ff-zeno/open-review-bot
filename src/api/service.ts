import type { GlobalConfig, Job, JobState, RepoConfig } from "../lib/types.ts";
import { branchSha, ensureCommit, ensureMirror, fetchBranch, isAncestorCommit, isPlainBranchName, runGit, type GitAuth } from "../prepare/mirror.ts";
import type { QueueStore } from "../queue/store.ts";
import type { RefsInput, RefsOutcome, ReviewState, ReviewStatus, SubmitInput, SubmitOutcome } from "./types.ts";
import { annotateReport } from "../report/model.ts";

export interface ReviewService {
  submit(input: SubmitInput): Promise<SubmitOutcome>;
  /** Null when unknown. Callers apply repository read permission before exposing it. */
  status(jobId: string): ReviewStatus | null;
  /** Newest first; list rows carry `result: null`. */
  list(filter: { repositories: readonly string[]; state?: ReviewState; limit: number }): ReviewStatus[];
  resolveRefs(input: RefsInput): Promise<RefsOutcome>;
}

export interface ReviewServiceDeps {
  cfg: Pick<GlobalConfig, "work_dir" | "http">;
  repos: Map<string, RepoConfig>;
  queue: QueueStore;
  /** Git credentials for fetching the configured origin; undefined for unauthenticated (local) origins. */
  gitAuth?: (repo: string) => Promise<GitAuth | undefined>;
  log?: (msg: string) => void;
}

const REASON = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Reasons leave the server only as short codes; anything else (legacy free text) collapses to `error`. */
export function sanitizeReason(reason: string | null): string | null {
  if (reason === null) return null;
  return REASON.test(reason) ? reason : "error";
}

export function createReviewService(deps: ReviewServiceDeps): ReviewService {
  const { cfg, repos, queue } = deps;
  const toStatus = (job: Job, withResult: boolean): ReviewStatus => {
    const stage = queue.stageOf(job.id);
    const stored = withResult && job.state === "completed" ? queue.resultFor(job.id) : null;
    // A `completed` row without its stored result is never presented as completed evidence.
    const state: ReviewState = job.state === "completed" && withResult && !stored ? "unavailable" : job.state;
    const origin = cfg.http?.public_origin;
    const result = stored && origin
      ? { ...stored, report: annotateReport(stored.review, job.id, origin) }
      : stored;
    return {
      schema_version: 1,
      job_id: job.id,
      kind: job.kind,
      repository: job.repo,
      pull_request: job.pr,
      head_sha: job.head_sha,
      base_sha: job.base_sha,
      merge_base_sha: job.merge_base_sha,
      state,
      reason: state === "unavailable" && job.state === "completed" ? "result-unavailable" : sanitizeReason(job.reason),
      stage: stage?.stage ?? null,
      created_at: job.created_at,
      updated_at: job.updated_at,
      requested_by: job.requested_by,
      title: job.title,
      result,
      costs: queue.providerCostSummary(job.id),
    };
  };

  const mirror = async (repo: RepoConfig): Promise<{ gitDir: string; auth: GitAuth | undefined }> => {
    const auth = await deps.gitAuth?.(repo.name);
    return { gitDir: await ensureMirror(cfg, repo, auth), auth };
  };

  return {
    async submit(input) {
      const repo = repos.get(input.repository);
      if (!repo) return { kind: "unavailable" };
      if (!repo.base_branches.includes(input.base_ref)) return { kind: "unprocessable", reason: "base_ref_not_permitted" };
      const existing = input.force ? undefined : queue.findReusableReview(repo.name, input.head_sha);
      if (existing) return { kind: "accepted", status: toStatus(existing, false), created: false };
      let gitDir: string;
      let auth: GitAuth | undefined;
      try {
        ({ gitDir, auth } = await mirror(repo));
        await fetchBranch(gitDir, input.base_ref, auth);
      } catch (e) {
        deps.log?.(`submit ${repo.name}: origin unavailable: ${(e as Error).message}`);
        return { kind: "busy", status: 503 };
      }
      if (!(await ensureCommit(gitDir, input.head_sha, auth))) return { kind: "unprocessable", reason: "head_unavailable" };
      if (!(await ensureCommit(gitDir, input.base_sha, auth))) return { kind: "unprocessable", reason: "base_unavailable" };
      const tip = await branchSha(gitDir, input.base_ref);
      if (!tip) return { kind: "unprocessable", reason: "base_ref_unavailable" };
      if (!(await isAncestorCommit(gitDir, input.base_sha, tip))) return { kind: "unprocessable", reason: "base_not_in_base_ref" };
      const r = queue.enqueuePrePr(
        { repo: repo.name, head_sha: input.head_sha, base_sha: input.base_sha, base_ref: input.base_ref, title: input.title, requested_by: input.requested_by ?? null, force: input.force },
        cfg.http?.max_active_pre_pr ?? 20,
      );
      if ("busy" in r) return { kind: "busy", status: 429 };
      return { kind: "accepted", status: toStatus(r.job, false), created: r.inserted };
    },

    status(jobId) {
      const job = queue.get(jobId);
      return job ? toStatus(job, true) : null;
    },

    list(filter) {
      const states: JobState[] | undefined = filter.state ? [filter.state] : undefined;
      return queue.listJobs({ repositories: filter.repositories, states, limit: filter.limit }).map(j => toStatus(j, false));
    },

    async resolveRefs(input) {
      const repo = repos.get(input.repository);
      if (!repo) return { kind: "unavailable" };
      if (!isPlainBranchName(input.head_ref) || !isPlainBranchName(input.base_ref)) return { kind: "unprocessable", reason: "invalid_ref" };
      if (!repo.base_branches.includes(input.base_ref)) return { kind: "unprocessable", reason: "base_ref_not_permitted" };
      try {
        const { gitDir, auth } = await mirror(repo);
        const headFetched = await fetchBranch(gitDir, input.head_ref, auth);
        const baseFetched = await fetchBranch(gitDir, input.base_ref, auth);
        const head = headFetched ? await branchSha(gitDir, input.head_ref) : null;
        if (!head) return { kind: "unprocessable", reason: "head_ref_unavailable" };
        const base = baseFetched ? await branchSha(gitDir, input.base_ref) : null;
        if (!base) return { kind: "unprocessable", reason: "base_ref_unavailable" };
        const head_subject = (await runGit(["--git-dir", gitDir, "show", "-s", "--format=%s", head])).stdout.trim();
        return { kind: "resolved", repository: repo.name, head_sha: head, base_sha: base, base_ref: input.base_ref, head_subject };
      } catch (e) {
        deps.log?.(`refs ${repo.name}: ${(e as Error).message}`);
        return { kind: "unprocessable", reason: "origin_unavailable" };
      }
    },
  };
}
