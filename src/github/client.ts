import type { CheckSummary, PullRequestInfo } from "../lib/types.ts";
import { GitHubAuth, GitHubError, isRecord, splitRepo, type FetchFn, type GitHubAuthOpts } from "./auth.ts";
import type { PostedComment } from "../post/dedupe.ts";



export type TriggerComment = {
  key: string;
  /** Thread root for acknowledgements; `key` remains the original trigger for dedupe and reactions. */
  reply_key?: string;
  pr: number;
  body: string;
  user: string;
  user_type: string;
};

export type CommitStatusState = "pending" | "success" | "failure" | "error";

export type ComparisonFile = {
  filename: string;
  additions: number;
  deletions: number;
};

export type CommitComparison = {
  status: string;
  ahead_by: number;
  total_commits: number;
  files: ComparisonFile[];
};
export type IssueComment = {
  id: number;
  body: string;
};

export const FLUX_STATUS_CONTEXT = "open-review-bot";

export const MAX_CHECK_RUNS = 50;
export const MAX_ANNOTATIONS_PER_RUN = 20;
const MAX_PAGES = 50;
const MAX_RATE_RETRIES = 5;
const MAX_RETRY_AFTER_MS = 120_000;

const FAILED_CONCLUSION: Record<string, true> = {
  failure: true,
  timed_out: true,
  cancelled: true,
  action_required: true,
  startup_failure: true,
  stale: true,
};

export class GitHubClient {
  readonly auth: GitHubAuth;
  private readonly fetchFn: FetchFn;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: GitHubAuthOpts) {
    this.auth = new GitHubAuth(opts);
    this.fetchFn = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? (ms => Bun.sleep(ms));
  }

  async listOpenPulls(repo: string): Promise<PullRequestInfo[]> {
    const { owner, name } = splitRepo(repo);
    const url = `${this.auth.apiBase}/repos/${owner}/${name}/pulls?state=open&per_page=100`;
    const pages = await this.paginate(repo, url, body => (Array.isArray(body) ? body : []));
    return pages.map(p => mapPull(repo, p));
  }

  async getPull(repo: string, n: number): Promise<PullRequestInfo> {
    const { owner, name } = splitRepo(repo);
    const body = await this.installRequest(repo, "GET", `${this.auth.apiBase}/repos/${owner}/${name}/pulls/${n}`);
    return mapPull(repo, body);
  }

  /** True when `ancestor` is an ancestor of `descendant` (or they are the same SHA). */
  async isAncestor(repo: string, ancestor: string, descendant: string): Promise<boolean> {
    if (ancestor === descendant) return true;
    const { owner, name } = splitRepo(repo);
    const url = `${this.auth.apiBase}/repos/${owner}/${name}/compare/${encodeURIComponent(ancestor)}...${encodeURIComponent(descendant)}`;
    try {
      const body = await this.installRequest(repo, "GET", url);
      if (!isRecord(body) || typeof body.status !== "string") return false;
      return body.status === "ahead" || body.status === "identical";
    } catch (e) {
      if (e instanceof GitHubError && (e.status === 404 || e.status === 422)) return false;
      throw e;
    }
  }
  /**
   * Compare two commits using GitHub's compare API. `files` is normalized so
   * stale-review policy does not depend on the raw API payload.
   */
  async compareCommits(repo: string, ancestor: string, descendant: string): Promise<CommitComparison> {
    const { owner, name } = splitRepo(repo);
    const url = `${this.auth.apiBase}/repos/${owner}/${name}/compare/${encodeURIComponent(ancestor)}...${encodeURIComponent(descendant)}`;
    const body = await this.installRequest(repo, "GET", url);
    if (!isRecord(body)) throw new Error("commit comparison is not an object");
    const files: ComparisonFile[] = [];
    if (Array.isArray(body.files)) {
      for (const file of body.files) {
        if (!isRecord(file) || typeof file.filename !== "string") continue;
        files.push({
          filename: file.filename,
          additions: typeof file.additions === "number" ? file.additions : 0,
          deletions: typeof file.deletions === "number" ? file.deletions : 0,
        });
      }
    }
    const total = typeof body.total_commits === "number"
      ? body.total_commits
      : Array.isArray(body.commits)
        ? body.commits.length
        : 0;
    return {
      status: typeof body.status === "string" ? body.status : "",
      ahead_by: typeof body.ahead_by === "number" ? body.ahead_by : total,
      total_commits: total,
      files,
    };
  }

  async createCommitStatus(
    repo: string,
    sha: string,
    state: CommitStatusState,
    description: string,
    targetUrl?: string,
    context = FLUX_STATUS_CONTEXT,
  ): Promise<void> {
    const { owner, name } = splitRepo(repo);
    const body: Record<string, string> = { state, context, description };
    if (targetUrl) body.target_url = targetUrl;
    await this.installRequest(
      repo,
      "POST",
      `${this.auth.apiBase}/repos/${owner}/${name}/statuses/${encodeURIComponent(sha)}`,
      JSON.stringify(body),
    );
  }


  async listPullReviewComments(repo: string, pr: number): Promise<PostedComment[]> {
    const { owner, name } = splitRepo(repo);
    const url = `${this.auth.apiBase}/repos/${owner}/${name}/pulls/${pr}/comments?per_page=100`;
    const pages = await this.paginate(repo, url, body => (Array.isArray(body) ? body : []));
    return pages.map(mapReviewComment);
  }

  async listPullReviews(repo: string, pr: number): Promise<PostedComment[]> {
    const { owner, name } = splitRepo(repo);
    const url = `${this.auth.apiBase}/repos/${owner}/${name}/pulls/${pr}/reviews?per_page=100`;
    const pages = await this.paginate(repo, url, body => (Array.isArray(body) ? body : []));
    return pages.map(mapReviewBody);
  }

  botLogin(): Promise<string> {
    return this.auth.botLogin();
  }

  async listTriggerComments(repo: string, since: string): Promise<TriggerComment[]> {
    const { owner, name } = splitRepo(repo);
    const q = `since=${encodeURIComponent(since)}&per_page=100&sort=updated&direction=asc`;
    const issues = await this.paginate(
      repo,
      `${this.auth.apiBase}/repos/${owner}/${name}/issues/comments?${q}`,
      body => (Array.isArray(body) ? body : []),
    );
    const reviews = await this.paginate(
      repo,
      `${this.auth.apiBase}/repos/${owner}/${name}/pulls/comments?${q}`,
      body => (Array.isArray(body) ? body : []),
    );
    const out: TriggerComment[] = [];
    for (const raw of issues) {
      const c = mapIssueTrigger(raw);
      if (c) out.push(c);
    }
    for (const raw of reviews) {
      const c = mapReviewTrigger(raw);
      if (c) out.push(c);
    }
    return out;
  }

  async reactEyes(repo: string, commentKey: string): Promise<void> {
    const { owner, name } = splitRepo(repo);
    const { kind, id } = parseCommentKey(commentKey);
    const path = kind === "issue" ? `issues/comments/${id}/reactions` : `pulls/comments/${id}/reactions`;
    await this.installRequest(repo, "POST", `${this.auth.apiBase}/repos/${owner}/${name}/${path}`, JSON.stringify({ content: "eyes" }));
  }

  /**
   * Answer a trigger comment where it was written: a conversation comment gets a PR conversation comment, an
   * inline review comment gets a reply in its thread.
   */
  async replyToTrigger(repo: string, pr: number, commentKey: string, body: string): Promise<{ id: number }> {
    const { owner, name } = splitRepo(repo);
    const { kind, id } = parseCommentKey(commentKey);
    if (kind === "issue") return this.createIssueComment(repo, pr, body);
    const raw = await this.installRequest(
      repo,
      "POST",
      `${this.auth.apiBase}/repos/${owner}/${name}/pulls/${pr}/comments/${id}/replies`,
      JSON.stringify({ body }),
    );
    if (!isRecord(raw) || typeof raw.id !== "number") throw new Error("reply to review comment: id missing");
    return { id: raw.id };
  }

  async createPullReview(
    repo: string,
    pr: number,
    input: {
      commit_id: string;
      body: string;
      event: "COMMENT" | "APPROVE";
      comments: Array<{ path: string; line: number; side: "RIGHT"; body: string }>;
    },
  ): Promise<{ id: number }> {
    const { owner, name } = splitRepo(repo);
    const raw = await this.installRequest(
      repo,
      "POST",
      `${this.auth.apiBase}/repos/${owner}/${name}/pulls/${pr}/reviews`,
      JSON.stringify(input),
    );
    if (!isRecord(raw) || typeof raw.id !== "number") throw new Error("create review: id missing");
    return { id: raw.id };
  }

  /** Every inline comment id of one review; a malformed row fails rather than yielding a short list. */
  async listReviewCommentIds(repo: string, pr: number, reviewId: number): Promise<number[]> {
    const { owner, name } = splitRepo(repo);
    const url = `${this.auth.apiBase}/repos/${owner}/${name}/pulls/${pr}/reviews/${reviewId}/comments?per_page=100`;
    const pages = await this.paginate(repo, url, body => {
      if (!Array.isArray(body)) throw new Error(`list review ${reviewId} comments: response is not an array`);
      return body;
    });
    return pages.map(row => {
      if (!isRecord(row) || typeof row.id !== "number") throw new Error(`list review ${reviewId} comments: id missing`);
      return row.id;
    });
  }

  async createIssueComment(repo: string, pr: number, body: string): Promise<{ id: number }> {
    const { owner, name } = splitRepo(repo);
    const raw = await this.installRequest(
      repo,
      "POST",
      `${this.auth.apiBase}/repos/${owner}/${name}/issues/${pr}/comments`,
      JSON.stringify({ body }),
    );
    if (!isRecord(raw) || typeof raw.id !== "number") throw new Error("create issue comment: id missing");
    return { id: raw.id };
  }
  async listIssueComments(repo: string, pr: number): Promise<IssueComment[]> {
    const { owner, name } = splitRepo(repo);
    const url = `${this.auth.apiBase}/repos/${owner}/${name}/issues/${pr}/comments?per_page=100`;
    const pages = await this.paginate(repo, url, body => (Array.isArray(body) ? body : []));
    const out: IssueComment[] = [];
    for (const row of pages) {
      if (!isRecord(row) || typeof row.id !== "number") continue;
      out.push({ id: row.id, body: typeof row.body === "string" ? row.body : "" });
    }
    return out;
  }

  async updateIssueComment(repo: string, commentId: number, body: string): Promise<void> {
    const { owner, name } = splitRepo(repo);
    await this.installRequest(
      repo,
      "PATCH",
      `${this.auth.apiBase}/repos/${owner}/${name}/issues/comments/${commentId}`,
      JSON.stringify({ body }),
    );
  }

  async updatePullReviewComment(repo: string, commentId: number, body: string): Promise<void> {
    const { owner, name } = splitRepo(repo);
    await this.installRequest(
      repo,
      "PATCH",
      `${this.auth.apiBase}/repos/${owner}/${name}/pulls/comments/${commentId}`,
      JSON.stringify({ body }),
    );
  }


  async listCheckRunsForRef(repo: string, sha: string): Promise<CheckSummary[]> {
    const { owner, name } = splitRepo(repo);
    const url = `${this.auth.apiBase}/repos/${owner}/${name}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`;
    const runs = await this.paginate(repo, url, body => {
      if (!isRecord(body) || !Array.isArray(body.check_runs)) return [];
      return body.check_runs;
    });
    const capped = runs.slice(0, MAX_CHECK_RUNS);
    const out: CheckSummary[] = [];
    for (const run of capped) {
      if (!isRecord(run) || typeof run.name !== "string") continue;
      const conclusion = run.conclusion == null ? null : String(run.conclusion);
      const summary: CheckSummary = {
        name: run.name,
        status: typeof run.status === "string" ? run.status : "",
        conclusion,
        annotations: [],
      };
      const id = run.id;
      if (typeof id === "number" && conclusion != null && FAILED_CONCLUSION[conclusion]) {
        summary.annotations = await this.listAnnotations(repo, owner, name, id);
      }
      out.push(summary);
    }
    return out;
  }

  private async listAnnotations(
    repo: string,
    owner: string,
    name: string,
    checkRunId: number,
  ): Promise<CheckSummary["annotations"]> {
    const url = `${this.auth.apiBase}/repos/${owner}/${name}/check-runs/${checkRunId}/annotations?per_page=100`;
    const rows = await this.paginate(repo, url, body => (Array.isArray(body) ? body : []));
    const out: CheckSummary["annotations"] = [];
    for (const row of rows.slice(0, MAX_ANNOTATIONS_PER_RUN)) {
      if (!isRecord(row)) continue;
      const line = typeof row.start_line === "number" ? row.start_line : typeof row.end_line === "number" ? row.end_line : null;
      out.push({
        path: typeof row.path === "string" ? row.path : "",
        line,
        level: typeof row.annotation_level === "string" ? row.annotation_level : "",
        message: typeof row.message === "string" ? row.message : "",
      });
    }
    return out;
  }

  private async paginate(repo: string, startUrl: string, extract: (body: unknown) => unknown[]): Promise<unknown[]> {
    const out: unknown[] = [];
    let url: string | null = startUrl;
    let pages = 0;
    while (url) {
      if (++pages > MAX_PAGES) throw new Error(`GitHub pagination exceeded ${MAX_PAGES} pages`);
      const { body, headers } = await this.installRequestRaw(repo, "GET", url);
      out.push(...extract(body));
      url = nextLink(headers.get("link"));
    }
    return out;
  }

  private async installRequest(repo: string, method: string, url: string, body?: string): Promise<unknown> {
    const { body: parsed } = await this.installRequestRaw(repo, method, url, body);
    return parsed;
  }

  private async installRequestRaw(
    repo: string,
    method: string,
    url: string,
    body?: string,
  ): Promise<{ body: unknown; headers: Headers }> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.auth.installationToken(repo);
      const res = await this.fetchFn(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "open-review-bot",
          ...(body != null ? { "Content-Type": "application/json" } : {}),
        },
        body,
      });
      const text = await res.text();
      if ((res.status === 403 || res.status === 429) && attempt < MAX_RATE_RETRIES) {
        const wait = retryAfterMs(res.headers);
        if (wait != null) {
          await this.sleep(wait);
          continue;
        }
      }
      if (!res.ok) throw new GitHubError(res.status, method, url, text);
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text) as unknown;
        } catch {
          throw new Error(`GitHub ${method} ${url}: response is not JSON`);
        }
      }
      return { body: parsed, headers: res.headers };
    }
  }
}

export type { GitHubAuthOpts };

function retryAfterMs(headers: Headers): number | null {
  const raw = headers.get("retry-after");
  if (!raw) return null;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec >= 0) return Math.min(sec * 1000, MAX_RETRY_AFTER_MS);
  const when = Date.parse(raw);
  if (Number.isFinite(when)) return Math.min(Math.max(0, when - Date.now()), MAX_RETRY_AFTER_MS);
  return null;
}

function mapPull(repo: string, raw: unknown): PullRequestInfo {
  if (!isRecord(raw)) throw new Error("pull payload is not an object");
  const user = isRecord(raw.user) ? raw.user : null;
  const base = isRecord(raw.base) ? raw.base : null;
  const head = isRecord(raw.head) ? raw.head : null;
  if (typeof raw.number !== "number") throw new Error("pull number missing");
  if (typeof raw.title !== "string") throw new Error("pull title missing");
  if (typeof raw.html_url !== "string") throw new Error("pull html_url missing");
  if (typeof raw.updated_at !== "string") throw new Error("pull updated_at missing");
  if (typeof raw.created_at !== "string") throw new Error("pull created_at missing");
  if (!head || typeof head.sha !== "string") throw new Error("pull head.sha missing");
  if (!base || typeof base.ref !== "string") throw new Error("pull base.ref missing");
  if (typeof base.sha !== "string") throw new Error("pull base.sha missing");
  return {
    repo,
    number: raw.number,
    title: raw.title,
    body: typeof raw.body === "string" ? raw.body : "",
    author: user && typeof user.login === "string" ? user.login : "",
    draft: raw.draft === true,
    closed: raw.state === "closed",
    base_ref: base.ref,
    head_ref: typeof head.ref === "string" ? head.ref : "",
    base_sha: base.sha,
    head_sha: head.sha,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
    html_url: raw.html_url,
  };
}

function loginOf(raw: Record<string, unknown>): string {
  const user = isRecord(raw.user) ? raw.user : null;
  return user && typeof user.login === "string" ? user.login : "";
}

/** `issue:<id>` or `review:<id>`, as produced by `listTriggerComments`. */
function parseCommentKey(commentKey: string): { kind: "issue" | "review"; id: string } {
  const sep = commentKey.indexOf(":");
  const kind = commentKey.slice(0, sep);
  const id = commentKey.slice(sep + 1);
  if ((kind !== "issue" && kind !== "review") || !/^[0-9]+$/.test(id)) throw new Error(`bad comment key ${commentKey}`);
  return { kind, id };
}

function mapIssueTrigger(raw: unknown): TriggerComment | null {
  if (!isRecord(raw) || typeof raw.id !== "number" || typeof raw.body !== "string") return null;
  if (typeof raw.html_url !== "string") return null;
  const pr = raw.html_url.match(/\/pull\/(\d+)(?:#|$)/);
  if (!pr) return null;
  const user = isRecord(raw.user) ? raw.user : null;
  return {
    key: `issue:${raw.id}`,
    pr: Number(pr[1]),
    body: raw.body,
    user: user && typeof user.login === "string" ? user.login : "",
    user_type: user && typeof user.type === "string" ? user.type : "",
  };
}

function mapReviewTrigger(raw: unknown): TriggerComment | null {
  if (!isRecord(raw) || typeof raw.id !== "number" || typeof raw.body !== "string") return null;
  const url = typeof raw.pull_request_url === "string" ? raw.pull_request_url : "";
  const pr = url.match(/\/pulls\/(\d+)$/);
  if (!pr) return null;
  const user = isRecord(raw.user) ? raw.user : null;
  return {
    key: `review:${raw.id}`,
    reply_key: `review:${typeof raw.in_reply_to_id === "number" ? raw.in_reply_to_id : raw.id}`,
    pr: Number(pr[1]),
    body: raw.body,
    user: user && typeof user.login === "string" ? user.login : "",
    user_type: user && typeof user.type === "string" ? user.type : "",
  };
}

function asLine(v: unknown): number | null {
  return typeof v === "number" ? v : null;
}

function mapReviewComment(raw: unknown): PostedComment {
  if (!isRecord(raw)) throw new Error("review comment is not an object");
  const line = asLine(raw.line) ?? asLine(raw.original_line);
  const start = asLine(raw.start_line) ?? asLine(raw.original_start_line);
  return {
    user: loginOf(raw),
    path: typeof raw.path === "string" ? raw.path : null,
    line,
    start_line: start,
    body: typeof raw.body === "string" ? raw.body : "",
  };
}

function mapReviewBody(raw: unknown): PostedComment {
  if (!isRecord(raw)) throw new Error("pull review is not an object");
  return {
    user: loginOf(raw),
    path: null,
    line: null,
    start_line: null,
    body: typeof raw.body === "string" ? raw.body : "",
  };
}

function nextLink(link: string | null): string | null {
  if (!link) return null;
  for (const part of link.split(",")) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="?next"?/i);
    if (m?.[1]) return m[1];
  }
  return null;
}
