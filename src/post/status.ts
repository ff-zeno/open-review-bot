import type { CommitStatusState, GitHubClient } from "../github/client.ts";
import type { RepoConfig, Review } from "../lib/types.ts";

export type StatusGitHub = Pick<GitHubClient, "createCommitStatus">;

const warned403 = new WeakMap<object, Set<string>>();
const statusChains = new WeakMap<object, Map<string, Promise<void>>>();

/** Statuses are merge-gate evidence, but a missing App permission must never fail review work. */
export async function setFluxStatus(
  gh: StatusGitHub,
  repo: Pick<RepoConfig, "base_branches" | "review_status" | "flux_review_status"> | undefined,
  repository: string,
  baseRef: string,
  sha: string,
  state: CommitStatusState,
  description: string,
  log?: (message: string) => void,
  enabled = true,
): Promise<void> {
  if (!enabled || !statusEnabled(repo, baseRef)) return;
  let chains = statusChains.get(gh);
  if (!chains) {
    chains = new Map();
    statusChains.set(gh, chains);
  }
  const key = `${repository}@${sha}`;
  const previous = chains.get(key) ?? Promise.resolve();
  const current = previous.then(() => sendStatus(gh, repository, sha, state, description, log));
  chains.set(key, current);
  try {
    await current;
  } finally {
    if (chains.get(key) === current) chains.delete(key);
  }
}

async function sendStatus(
  gh: StatusGitHub,
  repository: string,
  sha: string,
  state: CommitStatusState,
  description: string,
  log?: (message: string) => void,
): Promise<void> {
  try {
    await gh.createCommitStatus(repository, sha, state, description);
  } catch (error) {
    const status = errorStatus(error);
    if (status === 403) {
      let repos = warned403.get(gh);
      if (!repos) {
        repos = new Set<string>();
        warned403.set(gh, repos);
      }
      if (!repos.has(repository)) {
        repos.add(repository);
        log?.(`commit status disabled for ${repository}: GitHub App lacks statuses:write permission`);
      }
      return;
    }
    // Status publication is optional evidence. Keep review execution independent of transient GitHub failures.
    log?.(`commit status ${state} for ${repository}@${sha}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function statusEnabled(
  repo: Pick<RepoConfig, "base_branches" | "review_status" | "flux_review_status"> | undefined,
  baseRef: string,
): boolean {
  const flag = repo?.review_status ?? repo?.flux_review_status;
  return Boolean(repo && repo.base_branches.includes(baseRef) && flag !== false);
}

export type ReviewStatusSummary = {
  state: "success" | "failure";
  blocking: number;
  openMinor: number;
  description: string;
};

/** P0/P1 findings and unresolved minor memory entries both keep the merge gate red. */
export function reviewStatusSummary(review: Review): ReviewStatusSummary {
  const blocking = review.findings.filter(f => f.priority === "P0" || f.priority === "P1").length;
  let openMinor = 0;
  if ("open_minor_findings" in review && Array.isArray(review.open_minor_findings)) {
    openMinor = review.open_minor_findings.length;
  }
  if (blocking === 0 && openMinor === 0) {
    return { state: "success", blocking, openMinor, description: "open-review-bot review passed" };
  }
  const parts: string[] = [];
  if (blocking) parts.push(`${blocking} blocking finding${blocking === 1 ? "" : "s"}`);
  if (openMinor) parts.push(`${openMinor} open minor finding${openMinor === 1 ? "" : "s"}`);
  return { state: "failure", blocking, openMinor, description: `open-review-bot: ${parts.join(", ")}` };
}

export async function setReviewStatus(
  gh: StatusGitHub,
  repo: Pick<RepoConfig, "base_branches" | "review_status" | "flux_review_status"> | undefined,
  repository: string,
  baseRef: string,
  sha: string,
  review: Review,
  log?: (message: string) => void,
  enabled = true,
): Promise<void> {
  const summary = reviewStatusSummary(review);
  await setFluxStatus(gh, repo, repository, baseRef, sha, summary.state, summary.description, log, enabled);
}

function errorStatus(error: unknown): number | null {
  if (!error || typeof error !== "object" || !("status" in error)) return null;
  const status = error.status;
  return typeof status === "number" ? status : null;
}
