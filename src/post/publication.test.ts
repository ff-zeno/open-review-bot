import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";
import type { FetchFn } from "../github/auth.ts";
import { GitHubClient } from "../github/client.ts";
import type { GlobalConfig } from "../lib/types.ts";
import { postLive, PublicationIncompleteError } from "./live.ts";
import type { PostPlan } from "./render.ts";

// Drives postLive through the real GitHubClient against an in-memory GitHub that assigns ids,
// paginates review comments, and can reject chosen requests.

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const ID_ENV = "FLUX_REVIEW_GH_APP_ID";
const KEY_ENV = "FLUX_REVIEW_GH_APP_PRIVATE_KEY";
const infisical: GlobalConfig["infisical"] = {
  project_id: "x",
  env: "prod",
  path: "/flux-review",
  anthropic_key_env: "A",
  github_app_id_env: ID_ENV,
  github_app_private_key_env: KEY_ENV,
};

const REPO = "acme/app";
const PR = 12;
const SHA = "0123456789abcdef0123456789abcdef01234567";
const API = "https://gh.test";

afterEach(() => {
  delete process.env[ID_ENV];
  delete process.env[KEY_ENV];
});

type Review = { id: number; commit_id: string; event: string; body: string; commentIds: number[] };

function fakeGitHub(opts: {
  /** Status to return for the nth (0-based) review POST. */
  reviewStatus?: Record<number, { status: number; body: string }>;
  /** Status to return for the nth (0-based) issue comment POST. */
  issueStatus?: Record<number, number>;
  /** Inline comments the listing omits, simulating an incomplete enumeration. */
  hideInline?: number;
  /** Corrupt the listing with a row lacking an id. */
  malformedListing?: boolean;
}) {
  let nextId = 1000;
  const reviews: Review[] = [];
  const issueComments: Array<{ id: number; body: string }> = [];
  let reviewPosts = 0;
  let issuePosts = 0;
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const fetchFn: FetchFn = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.pathname;
    if (method === "GET" && path === `/repos/${REPO}/installation`) return json(200, { id: 7 });
    if (method === "POST" && path === "/app/installations/7/access_tokens") {
      return json(200, { token: "ghs_t", expires_at: "2026-04-01T13:00:00.000Z" });
    }
    if (method === "POST" && path === `/repos/${REPO}/pulls/${PR}/reviews`) {
      const reject = opts.reviewStatus?.[reviewPosts++];
      if (reject) return new Response(reject.body, { status: reject.status });
      const input = JSON.parse(String(init?.body)) as { commit_id: string; event: string; body: string; comments: unknown[] };
      const review: Review = { id: ++nextId, commit_id: input.commit_id, event: input.event, body: input.body, commentIds: [] };
      for (const _ of input.comments) review.commentIds.push(++nextId);
      reviews.push(review);
      return json(200, { id: review.id });
    }
    const listing = new RegExp(`^/repos/${REPO}/pulls/${PR}/reviews/(\\d+)/comments$`).exec(path);
    if (method === "GET" && listing) {
      const review = reviews.find(r => r.id === Number(listing[1]));
      if (!review) return new Response("not found", { status: 404 });
      const visible = review.commentIds.slice(0, review.commentIds.length - (opts.hideInline ?? 0));
      const page = Number(url.searchParams.get("page") ?? "1");
      const rows: unknown[] = visible.slice(page - 1, page).map(id => ({ id }));
      if (opts.malformedListing && page === 1) rows.push({ body: "no id" });
      const headers: Record<string, string> = page < visible.length
        ? { link: `<${API}${path}?per_page=1&page=${page + 1}>; rel="next"` }
        : {};
      return json(200, rows, headers);
    }
    if (method === "POST" && path === `/repos/${REPO}/issues/${PR}/comments`) {
      const status = opts.issueStatus?.[issuePosts++];
      if (status) return new Response("failed", { status });
      const comment = { id: ++nextId, body: (JSON.parse(String(init?.body)) as { body: string }).body };
      issueComments.push(comment);
      return json(201, { id: comment.id });
    }
    return new Response(`unmocked ${method} ${path}`, { status: 599 });
  };
  process.env[ID_ENV] = "99";
  process.env[KEY_ENV] = privateKey;
  const gh = new GitHubClient({
    cfg: { infisical },
    fetch: fetchFn,
    now: () => Date.parse("2026-04-01T12:00:00.000Z"),
    apiBase: API,
  });
  return { gh, reviews, issueComments };
}

function plan(over: Partial<PostPlan> = {}): PostPlan {
  return {
    summaryMarkdown: "summary\n",
    extraComments: [
      { kind: "table", body: "overflow one" },
      { kind: "table", body: "overflow two" },
    ],
    inline: [
      { path: "src/a.ts", line: 4, side: "RIGHT", commit_id: SHA, body: "finding a" },
      { path: "src/b.ts", line: 9, side: "RIGHT", commit_id: SHA, body: "finding b" },
      { path: "src/c.ts", line: 2, side: "RIGHT", commit_id: SHA, body: "finding c" },
    ],
    summaryOnly: [],
    commitSha: SHA,
    event: "COMMENT",
    ...over,
  };
}

/** Parses the marker as a consumer would: any field order, exact field set. */
function markers(comments: Array<{ body: string }>): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const c of comments) {
    const m = /<!-- open-review-bot:complete:v1 (\{[^\n]*\}) -->/.exec(c.body);
    if (m?.[1]) out.push(JSON.parse(m[1]) as Record<string, unknown>);
  }
  return out;
}

describe("live publication against a fake GitHub", () => {
  // case: BREV-001
  // case: BREV-008
  // Completion names the full head and every inline and overflow id.
  test("complete publication ends with one marker whose ids GitHub actually holds", async () => {
    const { gh, reviews, issueComments } = fakeGitHub({});
    const posted = await postLive(gh, REPO, PR, plan());
    const review = reviews[0];
    expect(reviews).toHaveLength(1);
    expect(review?.commit_id).toBe(SHA);
    expect(issueComments.map(c => c.body).slice(0, 2)).toEqual(["overflow one", "overflow two"]);
    expect(issueComments).toHaveLength(3);
    const last = issueComments[2];
    expect(last?.id).toBe(posted.completion_comment_id);
    expect(last?.body).toContain("open-review-bot finished publishing");
    const [marker] = markers(issueComments);
    expect(Object.keys(marker ?? {}).sort()).toEqual(
      ["extra_comment_ids", "head_sha", "inline_comment_ids", "pull_request", "repository", "review_id"],
    );
    expect(marker).toEqual({
      repository: REPO,
      pull_request: PR,
      head_sha: SHA,
      review_id: review?.id,
      inline_comment_ids: review?.commentIds,
      extra_comment_ids: issueComments.slice(0, 2).map(c => c.id),
    });
  });

  // case: BREV-016 — findings GitHub rejects inline stay in the summary; the marker covers the inline set actually posted.
  test("422 fallback moves rejected findings into the summary and certifies the kept inline set", async () => {
    const { gh, reviews, issueComments } = fakeGitHub({
      reviewStatus: { 0: { status: 422, body: '{"message":"Unprocessable","errors":["src/b.ts: line must be part of the diff"]}' } },
    });
    const posted = await postLive(gh, REPO, PR, plan());
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.body).toContain("### src/b.ts:9");
    expect(reviews[0]?.body).toContain("finding b");
    expect(reviews[0]?.commentIds).toHaveLength(2);
    expect(markers(issueComments)).toEqual([
      expect.objectContaining({ review_id: reviews[0]?.id, inline_comment_ids: reviews[0]?.commentIds }),
    ]);
    expect(posted.inline_comment_ids).toEqual(reviews[0]?.commentIds ?? []);
  });

  test("422 fallback that moves every inline finding still completes with an empty inline list", async () => {
    const { gh, reviews, issueComments } = fakeGitHub({
      reviewStatus: { 0: { status: 422, body: "line must be part of the diff" } },
    });
    await postLive(gh, REPO, PR, plan());
    expect(reviews[0]?.commentIds).toEqual([]);
    expect(markers(issueComments)).toEqual([expect.objectContaining({ inline_comment_ids: [] })]);
  });

  // case: BREV-004 — an overflow comment that fails leaves a partial publication with no marker.
  test("a failed overflow comment leaves no marker", async () => {
    const { gh, issueComments } = fakeGitHub({ issueStatus: { 1: 500 } });
    await expect(postLive(gh, REPO, PR, plan())).rejects.toBeInstanceOf(PublicationIncompleteError);
    expect(issueComments.map(c => c.body)).toEqual(["overflow one"]);
    expect(markers(issueComments)).toEqual([]);
  });

  test("a failed completion comment is reported as incomplete", async () => {
    const { gh, issueComments } = fakeGitHub({ issueStatus: { 2: 502 } });
    await expect(postLive(gh, REPO, PR, plan())).rejects.toBeInstanceOf(PublicationIncompleteError);
    expect(markers(issueComments)).toEqual([]);
  });

  // case: BREV-002 — an inline listing that does not show every posted comment cannot certify completion.
  test("an inline listing missing a posted comment posts no overflow and no marker", async () => {
    const { gh, issueComments } = fakeGitHub({ hideInline: 1 });
    await expect(postLive(gh, REPO, PR, plan())).rejects.toThrow("lists 2 inline comments; 3 were submitted");
    expect(issueComments).toEqual([]);
  });

  test("a malformed inline listing row fails instead of shortening the list", async () => {
    const { gh, issueComments } = fakeGitHub({ malformedListing: true });
    await expect(postLive(gh, REPO, PR, plan())).rejects.toThrow("id missing");
    expect(issueComments).toEqual([]);
  });

  test("a rejected review posts nothing", async () => {
    const { gh, reviews, issueComments } = fakeGitHub({ reviewStatus: { 0: { status: 500, body: "boom" } } });
    await expect(postLive(gh, REPO, PR, plan())).rejects.toThrow();
    expect(reviews).toEqual([]);
    expect(issueComments).toEqual([]);
  });

  // case: BREV-019 — a triage-skip approval still goes through the same completion contract.
  test("triage-skip approval publishes a marker with empty id lists", async () => {
    const { gh, reviews, issueComments } = fakeGitHub({});
    await postLive(gh, REPO, PR, plan({ inline: [], extraComments: [], event: "APPROVE" }));
    expect(reviews[0]?.event).toBe("APPROVE");
    expect(markers(issueComments)).toEqual([
      { repository: REPO, pull_request: PR, head_sha: SHA, review_id: reviews[0]?.id, inline_comment_ids: [], extra_comment_ids: [] },
    ]);
  });
});
