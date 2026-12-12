import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { GitHubError } from "../github/auth.ts";
import type { Review, ReviewFinding } from "../lib/types.ts";
import { QueueStore } from "../queue/store.ts";
import { finishReviewPost } from "../worker.ts";
import type { ExtraSummaryComment, InlineComment, PostPlan } from "./render.ts";
import { completionCommentBody, loadPlanSources, offendingInline, planLiveCalls, postLive, PublicationIncompleteError, reviewPayload, type LiveGitHub } from "./live.ts";

const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const repo = "acme/example-service";

function plan(over: Partial<PostPlan> = {}): PostPlan {
  const inline: InlineComment[] = over.inline ?? [
    { path: "src/a.ts", line: 4, side: "RIGHT", commit_id: SHA, body: "inline-a" },
    { path: "src/b.ts", line: 9, side: "RIGHT", commit_id: SHA, body: "inline-b" },
  ];
  const extraComments: ExtraSummaryComment[] = over.extraComments ?? [
    { kind: "table", body: "table-one" },
    { kind: "table", body: "table-two" },
  ];
  return {
    summaryMarkdown: "summary body\n",
    extraComments,
    inline,
    summaryOnly: [],
    commitSha: SHA,
    event: "COMMENT",
    ...over,
  };
}

function finding(over: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    priority: "P1",
    category: "correctness",
    file: "src/a.ts",
    line: 4,
    title: "Off-by-one",
    body: "End index is wrong.",
    fix: "Subtract one.",
    evidence: "slice(0, n)",
    agent_prompt: "Fix the slice.",
    lanes: ["correctness"],
    ...over,
  };
}

function review(findings: ReviewFinding[] = [finding()]): Review {
  return {
    schema_version: 1,
    job_id: "saas-1-aaaaaaaaaaaa",
    head_sha: SHA,
    walkthrough: ["Touches src/a.ts."],
    lanes: [{ id: "correctness", status: "completed", raw_findings: findings.length }],
    findings,
    dropped: [],
  };
}

function reviewingJob(q: QueueStore) {
  const { job } = q.enqueue({ repo, pr: 1709, head_sha: SHA, base_ref: "develop" });
  q.transition(job.id, "preparing");
  q.transition(job.id, "reviewing");
  const ready = q.get(job.id);
  if (!ready) throw new Error("missing job");
  return ready;
}

/** Reads a completion comment the way a consumer must: the marker JSON, nothing else. */
function completionRecord(body: string): unknown {
  const m = /<!-- open-review-bot:complete:v1 (\{.*\}) -->/.exec(body);
  if (!m?.[1]) throw new Error(`no completion marker in ${body}`);
  return JSON.parse(m[1]);
}

/** In-memory GitHub double that records every call and can fail chosen steps. */
function fakeGitHub(opts: { listed?: number[]; failExtraAt?: number; failList?: boolean } = {}) {
  const calls: string[] = [];
  const issueBodies: string[] = [];
  let nextId = 500;
  const gh: LiveGitHub = {
    async createPullReview(_repo, pr, input) {
      calls.push(`review ${pr} comments=${input.comments.length}`);
      return { id: 80 };
    },
    async listReviewCommentIds() {
      calls.push("list");
      if (opts.failList) throw new GitHubError(502, "GET", "https://gh.test/comments", "bad gateway");
      return opts.listed ?? [11, 12];
    },
    async createIssueComment(_repo, pr, body) {
      calls.push(`issue ${pr}`);
      if (opts.failExtraAt === issueBodies.length) throw new GitHubError(500, "POST", "https://gh.test/issues", "boom");
      issueBodies.push(body);
      return { id: ++nextId };
    },
  };
  return { gh, calls, issueBodies };
}

describe("postLive", () => {
  test("posts the review, extra comments, then a completion comment naming every id", async () => {
    const { gh, calls, issueBodies } = fakeGitHub();
    const ids = await postLive(gh, repo, 1709, plan());
    expect(calls).toEqual(["review 1709 comments=2", "list", "issue 1709", "issue 1709", "issue 1709"]);
    expect(issueBodies.slice(0, 2)).toEqual(["table-one", "table-two"]);
    expect(ids).toEqual({
      review_id: 80,
      commit_sha: SHA,
      inline_comment_ids: [11, 12],
      extra_comment_ids: [501, 502],
      completion_comment_id: 503,
    });
    expect(issueBodies[2]).toStartWith("open-review-bot finished publishing");
    expect(completionRecord(issueBodies[2] ?? "")).toEqual({
      repository: repo,
      pull_request: 1709,
      head_sha: SHA,
      review_id: 80,
      inline_comment_ids: [11, 12],
      extra_comment_ids: [501, 502],
    });
  });

  test("clean or triage-skip reviews still publish a completion comment with empty id lists", async () => {
    const { gh, issueBodies } = fakeGitHub({ listed: [] });
    const ids = await postLive(gh, repo, 7, plan({ inline: [], extraComments: [], event: "APPROVE" }));
    expect(ids.completion_comment_id).toBe(501);
    expect(completionRecord(issueBodies[0] ?? "")).toEqual({
      repository: repo,
      pull_request: 7,
      head_sha: SHA,
      review_id: 80,
      inline_comment_ids: [],
      extra_comment_ids: [],
    });
  });

  test("a failed extra comment leaves no completion comment", async () => {
    const { gh, issueBodies } = fakeGitHub({ failExtraAt: 1 });
    await expect(postLive(gh, repo, 1709, plan())).rejects.toBeInstanceOf(PublicationIncompleteError);
    expect(issueBodies).toEqual(["table-one"]);
  });

  test("a failed inline listing posts nothing further", async () => {
    const { gh, calls } = fakeGitHub({ failList: true });
    await expect(postLive(gh, repo, 1709, plan())).rejects.toBeInstanceOf(PublicationIncompleteError);
    expect(calls).toEqual(["review 1709 comments=2", "list"]);
  });

  test("an inline listing shorter than the submitted set posts nothing further", async () => {
    const { gh, calls } = fakeGitHub({ listed: [11] });
    await expect(postLive(gh, repo, 1709, plan())).rejects.toThrow("lists 1 inline comments; 2 were submitted");
    expect(calls).toEqual(["review 1709 comments=2", "list"]);
  });

  test("duplicate inline ids are not a complete listing", async () => {
    const { gh, issueBodies } = fakeGitHub({ listed: [11, 11] });
    await expect(postLive(gh, repo, 1709, plan())).rejects.toBeInstanceOf(PublicationIncompleteError);
    expect(issueBodies).toEqual([]);
  });

  test("refuses to post for an abbreviated head SHA", async () => {
    const { gh, calls } = fakeGitHub();
    await expect(postLive(gh, repo, 1709, plan({ commitSha: "aaaaaaa" }))).rejects.toThrow("not a full commit SHA");
    expect(calls).toEqual([]);
  });

  test("a failed review creation posts nothing", async () => {
    const { gh, calls } = fakeGitHub();
    gh.createPullReview = async () => {
      throw new GitHubError(500, "POST", "https://gh.test/reviews", "boom");
    };
    await expect(postLive(gh, repo, 1709, plan())).rejects.toBeInstanceOf(GitHubError);
    expect(calls).toEqual([]);
  });

  test("on 422 retries once with offending comments moved into the summary; completion counts the kept set", async () => {
    const payloads: Array<{ comments: number; body: string }> = [];
    const issueBodies: string[] = [];
    const gh: LiveGitHub = {
      async createPullReview(_repo, _pr, input) {
        payloads.push({ comments: input.comments.length, body: input.body });
        if (payloads.length === 1) {
          throw new GitHubError(422, "POST", "https://gh.test/reviews", "src/a.ts line is not part of the diff");
        }
        return { id: 81 };
      },
      async listReviewCommentIds() {
        return [22];
      },
      async createIssueComment(_repo, _pr, body) {
        issueBodies.push(body);
        return { id: 900 + issueBodies.length };
      },
    };
    const ids = await postLive(gh, repo, 1, plan());
    expect(payloads).toHaveLength(2);
    expect(payloads[0]?.comments).toBe(2);
    expect(payloads[1]?.comments).toBe(1);
    expect(payloads[1]?.body).toContain("### src/a.ts:4");
    expect(payloads[1]?.body).toContain("inline-a");
    expect(payloads[1]?.body).toContain("summary body");
    expect(ids).toEqual({
      review_id: 81,
      commit_sha: SHA,
      inline_comment_ids: [22],
      extra_comment_ids: [901, 902],
      completion_comment_id: 903,
    });
    expect(completionRecord(issueBodies[2] ?? "")).toMatchObject({ review_id: 81, inline_comment_ids: [22], extra_comment_ids: [901, 902] });
  });

  test("after a 422 retry the listing must match the kept set, not the original plan", async () => {
    let reviews = 0;
    const issueBodies: string[] = [];
    const gh: LiveGitHub = {
      async createPullReview() {
        if (++reviews === 1) throw new GitHubError(422, "POST", "https://gh.test/reviews", "src/a.ts line is not part of the diff");
        return { id: 81 };
      },
      async listReviewCommentIds() {
        return [22, 23];
      },
      async createIssueComment(_repo, _pr, body) {
        issueBodies.push(body);
        return { id: 1 };
      },
    };
    await expect(postLive(gh, repo, 1, plan())).rejects.toThrow("lists 2 inline comments; 1 were submitted");
    expect(issueBodies).toEqual([]);
  });

  test("a second 422 posts nothing", async () => {
    const issueBodies: string[] = [];
    const gh: LiveGitHub = {
      async createPullReview() {
        throw new GitHubError(422, "POST", "https://gh.test/reviews", "src/a.ts line is not part of the diff");
      },
      async listReviewCommentIds() {
        return [];
      },
      async createIssueComment(_repo, _pr, body) {
        issueBodies.push(body);
        return { id: 1 };
      },
    };
    await expect(postLive(gh, repo, 1, plan())).rejects.toBeInstanceOf(GitHubError);
    expect(issueBodies).toEqual([]);
  });

  test("redacts secret-like tokens in walkthrough, inline comments, and overflow comments before posting", async () => {
    const awsKey = "AKIA" + "THM5K2PQRSTUVWXY";
    const anthropicKey = "sk-ant-" + "api03-abcdefghijklmnopqrstuvwx";
    const githubPat = "ghp_" + "1234567890abcdef1234567890abcdef1234";
    const postedReviews: Array<{ body: string; comments: Array<{ body: string }> }> = [];
    const issueBodies: string[] = [];
    const gh: LiveGitHub = {
      async createPullReview(_repo, _pr, input) {
        postedReviews.push({
          body: input.body,
          comments: input.comments.map(c => ({ body: c.body })),
        });
        return { id: 91 };
      },
      async listReviewCommentIds() {
        return [301];
      },
      async createIssueComment(_repo, _pr, body) {
        issueBodies.push(body);
        return { id: 600 + issueBodies.length };
      },
    };

    await postLive(
      gh,
      repo,
      42,
      plan({
        summaryMarkdown: `Walkthrough leaked ${awsKey}\n`,
        inline: [{ path: "src/a.ts", line: 4, side: "RIGHT", commit_id: SHA, body: `Inline leaked ${anthropicKey}` }],
        extraComments: [{ kind: "details", body: `Extra leaked ${githubPat}` }],
      }),
    );

    expect(postedReviews).toHaveLength(1);
    expect(postedReviews[0]?.body).not.toContain(awsKey);
    expect(postedReviews[0]?.body).toContain("[REDACTED:");
    expect(postedReviews[0]?.comments[0]?.body).not.toContain(anthropicKey);
    expect(postedReviews[0]?.comments[0]?.body).toContain("[REDACTED:");
    expect(issueBodies[0]).not.toContain(githubPat);
    expect(issueBodies[0]).toContain("[REDACTED:");
  });

  test("falls back to regex redaction when gitleaks binary is unavailable in PATH", async () => {
    const awsKey = "AKIA" + "THM5K2PQRSTUVWXY";
    const slackToken = ["xoxb", "1234567890", "1234567890", "abcdefghijklmnopqrstuvwx"].join("-");
    const postedReviews: Array<{ body: string; comments: Array<{ body: string }> }> = [];
    const gh: LiveGitHub = {
      async createPullReview(_repo, _pr, input) {
        postedReviews.push({
          body: input.body,
          comments: input.comments.map(c => ({ body: c.body })),
        });
        return { id: 92 };
      },
      async listReviewCommentIds() {
        return [302];
      },
      async createIssueComment() {
        return { id: 701 };
      },
    };

    const prevPath = process.env.PATH;
    process.env.PATH = "";
    try {
      await postLive(
        gh,
        repo,
        43,
        plan({
          summaryMarkdown: `Fallback walkthrough ${awsKey}\n`,
          inline: [{ path: "src/a.ts", line: 4, side: "RIGHT", commit_id: SHA, body: `Fallback inline ${slackToken}` }],
          extraComments: [],
        }),
      );
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }

    expect(postedReviews[0]?.body).not.toContain(awsKey);
    expect(postedReviews[0]?.body).toContain("[REDACTED:aws-access-token]");
    expect(postedReviews[0]?.comments[0]?.body).not.toContain(slackToken);
    expect(postedReviews[0]?.comments[0]?.body).toContain("[REDACTED:slack-token]");
  });

  test("strips full PEM private key blocks even when gitleaks succeeds", async () => {
    const begin = "-----BEGIN " + "RSA PRIVATE KEY-----";
    const bodyLine = "MIIEowIBAAKCAQEA1234567890SECRETBASE64BODY";
    const end = "-----END " + "RSA PRIVATE KEY-----";
    const pem = `${begin}\n${bodyLine}\n${end}`;
    const postedReviews: Array<{ body: string; comments: Array<{ body: string }> }> = [];
    const gh: LiveGitHub = {
      async createPullReview(_repo, _pr, input) {
        postedReviews.push({
          body: input.body,
          comments: input.comments.map(c => ({ body: c.body })),
        });
        return { id: 93 };
      },
      async listReviewCommentIds() {
        return [303];
      },
      async createIssueComment() {
        return { id: 702 };
      },
    };

    await postLive(
      gh,
      repo,
      44,
      plan({
        summaryMarkdown: `Key:\n${pem}\n`,
        inline: [{ path: "src/a.ts", line: 4, side: "RIGHT", commit_id: SHA, body: `Inline:\n${pem}` }],
        extraComments: [],
      }),
    );

    expect(postedReviews[0]?.body).not.toContain(begin);
    expect(postedReviews[0]?.body).not.toContain(bodyLine);
    expect(postedReviews[0]?.body).not.toContain(end);
    expect(postedReviews[0]?.body).toContain("[REDACTED:private-key-pem]");
    expect(postedReviews[0]?.comments[0]?.body).not.toContain(bodyLine);
    expect(postedReviews[0]?.comments[0]?.body).not.toContain(end);
    expect(postedReviews[0]?.comments[0]?.body).toContain("[REDACTED:private-key-pem]");
  });
});

describe("offendingInline", () => {
  test("moves only comments whose path is named, otherwise all", () => {
    const inline = plan().inline;
    expect(offendingInline(inline, "src/a.ts is not part of the commit").map(c => c.path)).toEqual(["src/a.ts"]);
    expect(offendingInline(inline, "line must be part of the diff")).toEqual(inline);
  });
});

describe("planLiveCalls", () => {
  test("emits review, extra comments, then a lower-bound completion comment", () => {
    const p = plan();
    const calls = planLiveCalls(repo, 1709, p);
    expect(calls[0]).toEqual({
      method: "POST",
      path: `/repos/${repo}/pulls/1709/reviews`,
      bytes: Buffer.byteLength(JSON.stringify(reviewPayload(p))),
      exact: true,
    });
    expect(calls.slice(1, 3)).toEqual([
      {
        method: "POST",
        path: `/repos/${repo}/issues/1709/comments`,
        bytes: Buffer.byteLength(JSON.stringify({ body: "table-one" })),
        exact: true,
      },
      {
        method: "POST",
        path: `/repos/${repo}/issues/1709/comments`,
        bytes: Buffer.byteLength(JSON.stringify({ body: "table-two" })),
        exact: true,
      },
    ]);
    expect(calls).toHaveLength(4);
    const completion = calls[3];
    expect(completion).toMatchObject({ method: "POST", path: `/repos/${repo}/issues/1709/comments`, exact: false });
    const smallestReal = completionCommentBody({
      repository: repo,
      pull_request: 1709,
      head_sha: SHA,
      review_id: 1,
      inline_comment_ids: [1, 2],
      extra_comment_ids: [3, 4],
    });
    expect(completion?.bytes).toBeLessThan(Buffer.byteLength(JSON.stringify({ body: smallestReal })));
  });

  test("a clean review still plans the completion comment", () => {
    const calls = planLiveCalls(repo, 7, plan({ inline: [], extraComments: [], event: "APPROVE" }));
    expect(calls.map(c => c.exact)).toEqual([true, false]);
  });
});

describe("finishReviewPost", () => {
  test("shadow path does not post and leaves publication untouched", async () => {
    const q = new QueueStore(":memory:", 2);
    const job = reviewingJob(q);
    const logs: string[] = [];
    await finishReviewPost({
      mode: "shadow",
      job,
      review: review(),
      plan: plan(),
      queue: q,
      gh: {
        createPullReview: async () => {
          throw new Error("shadow must not post");
        },
        listReviewCommentIds: async () => {
          throw new Error("shadow must not post");
        },
        createIssueComment: async () => {
          throw new Error("shadow must not post");
        },
      },
      action: "post",
      live: { head_sha: SHA, base_sha: "c".repeat(40) },
      autoReview: false,
      runDir: "/tmp/run",
      log: m => logs.push(m),
    });
    expect(q.get(job.id)?.state).toBe("reviewing");
    expect(q.get(job.id)?.publication_state).toBe("none");
    expect(q.postedForJob(job.id)).toBeNull();
    expect(logs[0]).toContain("rendered");
  });

  test("live posts then records review, comment, and completion ids", async () => {
    const q = new QueueStore(":memory:", 2);
    const job = reviewingJob(q);
    await finishReviewPost({
      mode: "live",
      job,
      review: review(),
      plan: plan(),
      queue: q,
      gh: fakeGitHub().gh,
      action: "post",
      live: { head_sha: SHA, base_sha: "c".repeat(40) },
      autoReview: false,
      runDir: "/tmp/run",
      log: () => {},
    });
    expect(q.get(job.id)?.publication_state).toBe("posted");
    expect(q.postedForJob(job.id)).toEqual({
      job_id: job.id,
      review_id: 80,
      commit_sha: SHA,
      inline_comment_ids: [11, 12],
      extra_comment_ids: [501, 502],
      completion_comment_id: 503,
      posted_at: expect.any(String),
    });
    expect(q.postedForPr(repo, 1709)).toHaveLength(1);
  });

  // case: BREV-004 — partial posting must never be recorded as a finished review.
  test("incomplete live publication records nothing and marks publication failed", async () => {
    const q = new QueueStore(":memory:", 2);
    const job = reviewingJob(q);
    await finishReviewPost({
      mode: "live",
      job,
      review: review(),
      plan: plan(),
      queue: q,
      gh: fakeGitHub({ failExtraAt: 1 }).gh,
      action: "post",
      live: { head_sha: SHA, base_sha: "c".repeat(40) },
      autoReview: false,
      runDir: "/tmp/run",
      log: () => {},
    });
    expect(q.get(job.id)?.publication_state).toBe("failed");
    expect(q.get(job.id)?.state).toBe("reviewing");
    expect(q.postedForJob(job.id)).toBeNull();
  });

  test("a moved head enqueues a follow-up only with automatic review on", async () => {
    const newHead = "b".repeat(40);
    for (const autoReview of [false, true]) {
      const q = new QueueStore(":memory:", 2);
      const job = reviewingJob(q);
      await finishReviewPost({
        mode: "shadow", job, review: review(), plan: plan(), queue: q, gh: fakeGitHub().gh,
        action: "post_and_enqueue", live: { head_sha: newHead, base_sha: "c".repeat(40) }, autoReview, runDir: "/tmp/run", log: () => {},
      });
      expect(q.listByState("queued").map(j => j.head_sha)).toEqual(autoReview ? [newHead] : []);
    }
  });
});

describe("loadPlanSources", () => {
  // case: CLN-018
  test("posting a review reads only that job's run data", async () => {
    const root = await mkdtemp(join(tmpdir(), "flux-live-sidecar-"));
    try {
      const jobId = "acme-demo-1-" + "a".repeat(40);
      const runDir = join(root, "copy");
      const runsRoot = join(root, "work", "runs");
      const other = join(runsRoot, "other-job");
      const debug = join(root, ".orca", "debug", "session");
      await mkdir(runDir, { recursive: true });
      await mkdir(other, { recursive: true });
      await mkdir(debug, { recursive: true });
      const review = {
        schema_version: 1, job_id: jobId, head_sha: SHA, walkthrough: [], lanes: [], findings: [], dropped: [],
      };
      const manifest = { schema_version: 1, job_id: jobId, repo, pr: 1 };
      await writeFile(join(runDir, "review.json"), JSON.stringify(review));
      await writeFile(join(other, "manifest.json"), JSON.stringify(manifest));
      await writeFile(join(debug, "manifest.json"), JSON.stringify(manifest));
      await expect(loadPlanSources(runDir, runsRoot)).rejects.toThrow(/looked in .* and work\/runs/);

      const own = join(runsRoot, jobId);
      await mkdir(own, { recursive: true });
      await writeFile(join(own, "manifest.json"), JSON.stringify(manifest));
      const loaded = await loadPlanSources(runDir, runsRoot);
      expect(loaded.manifest.job_id).toBe(jobId);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

