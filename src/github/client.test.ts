import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";
import type { GlobalConfig } from "../lib/types.ts";
import type { FetchFn } from "./auth.ts";
import { GitHubClient } from "./client.ts";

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

function mockFetch(
  routes: Record<string, { status?: number; body: unknown; link?: string }>,
): { fetch: FetchFn; calls: string[] } {
  const calls: string[] = [];
  const fetchFn: FetchFn = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const key = `${method} ${url}`;
    calls.push(key);
    const hit = routes[key];
    if (!hit) return new Response(`unmocked ${key}`, { status: 599 });
    const headers = new Headers({ "content-type": "application/json" });
    if (hit.link) headers.set("link", hit.link);
    return new Response(JSON.stringify(hit.body), { status: hit.status ?? 200, headers });
  };
  return { fetch: fetchFn, calls };
}

function makeClient(fetchFn: FetchFn): GitHubClient {
  process.env[ID_ENV] = "99";
  process.env[KEY_ENV] = privateKey;
  return new GitHubClient({
    cfg: { infisical },
    fetch: fetchFn,
    now: () => Date.parse("2026-04-01T12:00:00.000Z"),
    apiBase: "https://gh.test",
  });
}

const AUTH: Record<string, { body: unknown }> = {
  "GET https://gh.test/repos/acme/app/installation": { body: { id: 7 } },
  "POST https://gh.test/app/installations/7/access_tokens": {
    body: { token: "ghs_t", expires_at: "2026-04-01T13:00:00.000Z" },
  },
};

afterEach(() => {
  delete process.env[ID_ENV];
  delete process.env[KEY_ENV];
});

const pr1 = {
  number: 12,
  title: "Fix",
  body: "n",
  draft: false,
  html_url: "https://github.com/acme/app/pull/12",
  created_at: "2026-03-31T00:00:00Z",
  updated_at: "2026-04-01T00:00:00Z",
  user: { login: "ada" },
  base: { ref: "develop", sha: "base0000000000000000000000000000000000aa" },
  head: { ref: "feature", sha: "abc123def4567890" },
};

describe("GitHubClient", () => {
  test("listOpenPulls paginates and maps PullRequestInfo", async () => {
    const { fetch } = mockFetch({
      ...AUTH,
      "GET https://gh.test/repos/acme/app/pulls?state=open&per_page=100": {
        body: [pr1],
        link: '<https://gh.test/repos/acme/app/pulls?state=open&per_page=100&page=2>; rel="next"',
      },
      "GET https://gh.test/repos/acme/app/pulls?state=open&per_page=100&page=2": {
        body: [{ ...pr1, number: 13, title: "Two", body: null, draft: true, html_url: "https://github.com/acme/app/pull/13" }],
      },
    });
    const pulls = await makeClient(fetch).listOpenPulls("acme/app");
    expect(pulls).toHaveLength(2);
    expect(pulls[0]).toEqual({
      repo: "acme/app",
      number: 12,
      title: "Fix",
      body: "n",
      author: "ada",
      draft: false,
      closed: false,
      base_ref: "develop",
      head_ref: "feature",
      base_sha: "base0000000000000000000000000000000000aa",
      head_sha: "abc123def4567890",
      created_at: "2026-03-31T00:00:00Z",
      updated_at: "2026-04-01T00:00:00Z",
      html_url: "https://github.com/acme/app/pull/12",
    });
    expect(pulls[1]?.draft).toBe(true);
    expect(pulls[1]?.body).toBe("");
  });

  test("getPull maps a single PR", async () => {
    const { fetch } = mockFetch({
      ...AUTH,
      "GET https://gh.test/repos/acme/app/pulls/12": { body: pr1 },
    });
    const pull = await makeClient(fetch).getPull("acme/app", 12);
    expect(pull.number).toBe(12);
    expect(pull.author).toBe("ada");
  });

  test("listCheckRunsForRef fetches annotations only for failed runs", async () => {
    const { fetch, calls } = mockFetch({
      ...AUTH,
      "GET https://gh.test/repos/acme/app/commits/deadbeef/check-runs?per_page=100": {
        body: {
          total_count: 2,
          check_runs: [
            { id: 1, name: "ok", status: "completed", conclusion: "success" },
            { id: 2, name: "ci", status: "completed", conclusion: "failure" },
          ],
        },
      },
      "GET https://gh.test/repos/acme/app/check-runs/2/annotations?per_page=100": {
        body: [{ path: "a.go", start_line: 9, annotation_level: "failure", message: "boom" }],
      },
    });
    const checks = await makeClient(fetch).listCheckRunsForRef("acme/app", "deadbeef");
    expect(checks).toEqual([
      { name: "ok", status: "completed", conclusion: "success", annotations: [] },
      {
        name: "ci",
        status: "completed",
        conclusion: "failure",
        annotations: [{ path: "a.go", line: 9, level: "failure", message: "boom" }],
      },
    ]);
    expect(calls.some(c => c.includes("check-runs/1/annotations"))).toBe(false);
    expect(calls.some(c => c.includes("check-runs/2/annotations"))).toBe(true);
  });

  test("isAncestor is true when compare status is ahead", async () => {
    const { fetch } = mockFetch({
      ...AUTH,
      "GET https://gh.test/repos/acme/app/compare/oldsha...newsha": { body: { status: "ahead", ahead_by: 3 } },
    });
    expect(await makeClient(fetch).isAncestor("acme/app", "oldsha", "newsha")).toBe(true);
  });

  test("isAncestor is false on 404 after a force-push", async () => {
    const { fetch } = mockFetch({
      ...AUTH,
      "GET https://gh.test/repos/acme/app/compare/gone...newsha": { status: 404, body: { message: "Not Found" } },
    });
    expect(await makeClient(fetch).isAncestor("acme/app", "gone", "newsha")).toBe(false);
  });

  test("listPullReviewComments maps path line and author", async () => {
    const { fetch } = mockFetch({
      ...AUTH,
      "GET https://gh.test/repos/acme/app/pulls/12/comments?per_page=100": {
        body: [{
          user: { login: "flux-review[bot]" },
          path: "a.go",
          line: 14,
          start_line: 10,
          body: "**nil deref**",
        }],
      },
    });
    expect(await makeClient(fetch).listPullReviewComments("acme/app", 12)).toEqual([
      { user: "flux-review[bot]", path: "a.go", line: 14, start_line: 10, body: "**nil deref**" },
    ]);
  });

  test("listTriggerComments maps PR issue comments and review comments, skips issues", async () => {
    const since = encodeURIComponent("2026-04-01T00:00:00.000Z");
    const { fetch } = mockFetch({
      ...AUTH,
      [`GET https://gh.test/repos/acme/app/issues/comments?since=${since}&per_page=100&sort=updated&direction=asc`]: {
        body: [
          {
            id: 11,
            body: "@flux-review review",
            html_url: "https://github.com/acme/app/pull/12#issuecomment-11",
            author_association: "MEMBER",
            user: { login: "ada", type: "User" },
          },
          {
            id: 12,
            body: "@flux-review review",
            html_url: "https://github.com/acme/app/issues/4#issuecomment-12",
            author_association: "OWNER",
            user: { login: "ada", type: "User" },
          },
        ],
      },
      [`GET https://gh.test/repos/acme/app/pulls/comments?since=${since}&per_page=100&sort=updated&direction=asc`]: {
        body: [
          {
            id: 21,
            body: "@flux-review full review",
            pull_request_url: "https://gh.test/repos/acme/app/pulls/12",
            author_association: "COLLABORATOR",
            user: { login: "ada", type: "User" },
          },
        ],
      },
    });
    expect(await makeClient(fetch).listTriggerComments("acme/app", "2026-04-01T00:00:00.000Z")).toEqual([
      { key: "issue:11", pr: 12, body: "@flux-review review", user: "ada", user_type: "User" },
      { key: "review:21", reply_key: "review:21", pr: 12, body: "@flux-review full review", user: "ada", user_type: "User" },
    ]);
  });

  test("reactEyes posts the eyes reaction", async () => {
    const { fetch, calls } = mockFetch({
      ...AUTH,
      "POST https://gh.test/repos/acme/app/issues/comments/11/reactions": { status: 201, body: { id: 1 } },
    });
    await makeClient(fetch).reactEyes("acme/app", "issue:11");
    expect(calls).toContain("POST https://gh.test/repos/acme/app/issues/comments/11/reactions");
  });

  // case: MACK-001
  // case: MACK-002
  test("replyToTrigger answers a conversation comment on the PR and an inline comment in its own thread", async () => {
    const { fetch, calls } = mockFetch({
      ...AUTH,
      "POST https://gh.test/repos/acme/app/issues/12/comments": { status: 201, body: { id: 501 } },
      "POST https://gh.test/repos/acme/app/pulls/12/comments/21/replies": { status: 201, body: { id: 502 } },
    });
    const gh = makeClient(fetch);
    expect(await gh.replyToTrigger("acme/app", 12, "issue:11", "queued")).toEqual({ id: 501 });
    expect(await gh.replyToTrigger("acme/app", 12, "review:21", "queued")).toEqual({ id: 502 });
    expect(calls.filter(c => c.startsWith("POST https://gh.test/repos/"))).toEqual([
      "POST https://gh.test/repos/acme/app/issues/12/comments",
      "POST https://gh.test/repos/acme/app/pulls/12/comments/21/replies",
    ]);
    await expect(gh.replyToTrigger("acme/app", 12, "review:21/../x", "queued")).rejects.toThrow("bad comment key");
  });

  test("botLogin is slug[bot]", async () => {
    const { fetch } = mockFetch({
      ...AUTH,
      "GET https://gh.test/app": { body: { slug: "flux-review" } },
    });
    expect(await makeClient(fetch).botLogin()).toBe("flux-review[bot]");
  });

  test("createPullReview and createIssueComment post then return ids", async () => {
    const { fetch, calls } = mockFetch({
      ...AUTH,
      "POST https://gh.test/repos/acme/app/pulls/12/reviews": { status: 200, body: { id: 80 } },
      "GET https://gh.test/repos/acme/app/pulls/12/reviews/80/comments?per_page=100": {
        body: [{ id: 11 }, { id: 12 }],
      },
      "POST https://gh.test/repos/acme/app/issues/12/comments": { status: 201, body: { id: 501 } },
    });
    const gh = makeClient(fetch);
    expect(
      await gh.createPullReview("acme/app", 12, {
        commit_id: "abc",
        body: "hi",
        event: "COMMENT",
        comments: [{ path: "a.ts", line: 1, side: "RIGHT", body: "n" }],
      }),
    ).toEqual({ id: 80 });
    expect(await gh.listReviewCommentIds("acme/app", 12, 80)).toEqual([11, 12]);
    expect(await gh.createIssueComment("acme/app", 12, "extra")).toEqual({ id: 501 });
    expect(calls).toContain("POST https://gh.test/repos/acme/app/pulls/12/reviews");
    expect(calls).toContain("POST https://gh.test/repos/acme/app/issues/12/comments");
  });

  test("sleeps on 403/429 with retry-after then retries", async () => {
    const slept: number[] = [];
    let hits = 0;
    process.env[ID_ENV] = "99";
    process.env[KEY_ENV] = privateKey;
    const fetchFn: FetchFn = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const key = `${method} ${url}`;
      if (AUTH[key]) {
        return new Response(JSON.stringify(AUTH[key]!.body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      hits++;
      if (hits === 1) {
        return new Response("secondary rate limit", {
          status: 403,
          headers: { "retry-after": "2", "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ id: 80 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const gh = new GitHubClient({
      cfg: { infisical },
      fetch: fetchFn,
      now: () => Date.parse("2026-04-01T12:00:00.000Z"),
      apiBase: "https://gh.test",
      sleep: async ms => {
        slept.push(ms);
      },
    });
    expect(await gh.createIssueComment("acme/app", 12, "x")).toEqual({ id: 80 });
    expect(slept).toEqual([2000]);
    expect(hits).toBe(2);
  });

  test("updatePullReviewComment PATCHes the review comment body", async () => {
    const { fetch, calls } = mockFetch({
      ...AUTH,
      "PATCH https://gh.test/repos/acme/app/pulls/comments/44": { body: {} },
    });
    await makeClient(fetch).updatePullReviewComment("acme/app", 44, "Estimate: 1 finder pass");
    expect(calls).toContain("PATCH https://gh.test/repos/acme/app/pulls/comments/44");
  });
});
