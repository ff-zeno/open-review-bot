import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { resolve } from "node:path";
import { GitHubClient, type TriggerComment } from "../github/client.ts";
import type { GlobalConfig, PullRequestInfo, RepoConfig } from "../lib/types.ts";
import { QueueStore } from "../queue/store.ts";
import { pollOnce, runPoller, type PollerGitHub } from "./poller.ts";
import { runTriage } from "../triage/index.ts";
import { createReviewService } from "../api/service.ts";

function repo(name: string, base_branches: string[]): RepoConfig {
  return {
    name,
    pack: "go",
    base_branches,
    clone_url: `https://github.com/${name}.git`,
    max_inline: 15,
    gitleaks_config: null,
    deny_paths: [],
    lanes: {},
  };
}

function pr(over: Partial<PullRequestInfo> & Pick<PullRequestInfo, "number" | "head_sha" | "updated_at">): PullRequestInfo {
  return {
    repo: "acme/app",
    title: "t",
    body: "",
    author: "ada",
    draft: false,
    closed: false,
    base_ref: "develop",
    head_ref: "feature",
    base_sha: "d".repeat(40),
    html_url: `https://github.com/acme/app/pull/${over.number}`,
    created_at: over.created_at ?? over.updated_at,
    ...over,
  };
}

function comment(over: Partial<TriggerComment> & Pick<TriggerComment, "key" | "pr" | "body">): TriggerComment {
  return {
    user: "ada",
    user_type: "User",
    ...over,
  };
}

const cfg = { poll_interval_s: 60, mention_handle: "flux-review", mode: "shadow" as const };
/** Automatic new-PR review is opt-in; these tests exercise it switched on. */
const autoCfg = { ...cfg, auto_review: true };
const now = () => new Date("2026-01-10T00:00:00.000Z");
const name = "acme/app";
const oldSha = "56db739aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const newSha = "e0b12debbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function queue(): QueueStore {
  return new QueueStore(":memory:", 2, now);
}

describe("pollOnce auto-review", () => {
  test("enqueues a new PR and skips an old PR even with recent activity", async () => {
    const q = queue();
    const pulls = [
      pr({ number: 1, head_sha: "draftdraftdraftdraft", updated_at: "2026-01-10T00:00:00.000Z", draft: true }),
      pr({ number: 2, head_sha: "basebasebasebasebase", updated_at: "2026-01-10T00:00:00.000Z", base_ref: "feature" }),
      pr({
        number: 3,
        head_sha: "oldoldoldoldoldoldol",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-10T00:00:00.000Z",
      }),
      pr({ number: 4, head_sha: "newnewnewnewnewnewne", created_at: "2026-01-10T00:00:00.000Z", updated_at: "2026-01-10T00:00:00.000Z" }),
    ];
    const counts = await pollOnce({
      cfg: autoCfg,
      repos: new Map([[name, repo(name, ["develop", "master"])]]),
      gh: { listOpenPulls: async () => pulls },
      queue: q,
      now,
      startedAt: now(),
    });
    expect(counts).toMatchObject({
      repos: 1,
      open_pulls: 4,
      enqueued: 1,
      skipped_draft: 1,
      skipped_base: 1,
      skipped_old: 1,
    });
    expect(q.listByState("queued")).toHaveLength(1);
    expect(q.listByState("queued")[0]?.pr).toBe(4);
  });

  test("review_since in config is the cutoff, not process start", async () => {
    const q = queue();
    const counts = await pollOnce({
      cfg: { ...autoCfg, review_since: "2026-01-09T00:00:00.000Z" },
      repos: new Map([[name, repo(name, ["develop"])]]),
      gh: {
        listOpenPulls: async () => [
          pr({ number: 1, head_sha: "aaaaaaaaaaaaaaaaaaaa", created_at: "2026-01-08T23:59:59.999Z", updated_at: "2026-01-10T00:00:00.000Z" }),
          pr({ number: 2, head_sha: "bbbbbbbbbbbbbbbbbbbb", created_at: "2026-01-09T00:00:00.000Z", updated_at: "2026-01-10T00:00:00.000Z" }),
        ],
      },
      queue: q,
      now,
      startedAt: now(),
    });
    expect(counts.enqueued).toBe(1);
    expect(counts.skipped_old).toBe(1);
    expect(q.listByState("queued")[0]?.pr).toBe(2);
  });

  test("a recent first commit does not admit a PR opened before the cutoff", async () => {
    const q = queue();
    const counts = await pollOnce({
      cfg: autoCfg,
      repos: new Map([[name, repo(name, ["develop"])]]),
      gh: {
        listOpenPulls: async () => [
          pr({
            number: 7,
            head_sha: "firstfirstfirstfirst",
            created_at: "2026-01-01T00:00:00.000Z",
            first_commit_at: "2026-01-10T00:00:00.000Z",
            updated_at: "2026-01-10T00:00:00.000Z",
          }),
        ],
      },
      queue: q,
      now,
      startedAt: now(),
    });
    expect(counts.enqueued).toBe(0);
  });

  test("new pushes to a PR with an existing job never auto-enqueue", async () => {
    const q = queue();
    q.enqueue({ repo: name, pr: 1643, head_sha: oldSha, base_ref: "develop" });
    q.setLastReviewed(name, 1643, oldSha);
    const counts = await pollOnce({
      cfg: autoCfg,
      repos: new Map([[name, repo(name, ["develop"])]]),
      gh: { listOpenPulls: async () => [pr({ number: 1643, head_sha: newSha, created_at: now().toISOString(), updated_at: now().toISOString() })] },
      queue: q, now, startedAt: now(),
    });
    expect(counts.enqueued).toBe(0);
    expect(q.jobBySha(name, 1643, newSha)).toBeNull();
  });
});

// case: PRV-024 — with default config a new PR, or a new push to a reviewed PR, queues nothing.
describe("pollOnce default configuration", () => {
  test("a new PR and a new head enqueue no review", async () => {
    const q = queue();
    q.setLastReviewed(name, 1643, oldSha);
    const counts = await pollOnce({
      cfg,
      repos: new Map([[name, repo(name, ["develop"])]]),
      gh: {
        listOpenPulls: async () => [
          pr({ number: 7, head_sha: newSha, created_at: now().toISOString(), updated_at: now().toISOString() }),
          pr({ number: 1643, head_sha: newSha, created_at: now().toISOString(), updated_at: now().toISOString() }),
        ],
      },
      queue: q, now, startedAt: now(),
    });
    expect(counts.enqueued).toBe(0);
    expect(q.listByState("queued")).toEqual([]);
  });
});

// case: PRV-025
test("with automatic review off, review and full-review mentions create pull_request jobs readable through the review API", async () => {
  const q = queue();
  const pulls = [7, 8].map(number => pr({ number, head_sha: `${number}`.repeat(40), created_at: "2025-06-01T00:00:00.000Z", updated_at: "2026-01-09T12:00:00.000Z" }));
  await pollOnce({
    cfg,
    repos: new Map([[name, repo(name, ["develop"])]]),
    gh: {
      listOpenPulls: async () => pulls,
      listTriggerComments: async () => [
        comment({ key: "issue:7", pr: 7, body: "@flux-review review" }),
        comment({ key: "issue:8", pr: 8, body: "@flux-review full review" }),
      ],
      reactEyes: async () => {},
      botLogin: async () => "flux-review[bot]",
    },
    queue: q, now, startedAt: now(),
  });
  const service = createReviewService({ cfg: { work_dir: "/nonexistent", http: null }, repos: new Map(), queue: q });
  const jobs = q.listByState("queued");
  expect(jobs.map(j => [j.kind, j.pr])).toEqual([["pull_request", 7], ["pull_request", 8]]);
  for (const job of jobs) {
    expect(job.requested_by).toBe("ada");
    q.transition(job.id, "preparing");
    q.transition(job.id, "reviewing");
    const review = { schema_version: 1 as const, job_id: job.id, head_sha: job.head_sha, walkthrough: ["w"], lanes: [], findings: [], dropped: [] };
    q.complete(job.id, { schema_version: 1, review, summary_markdown: `## PR ${job.pr}\n`, completed_at: now().toISOString() });
    expect(service.status(job.id)).toMatchObject({ kind: "pull_request", pull_request: job.pr, state: "completed", result: { summary_markdown: `## PR ${job.pr}\n` } });
  }
});

describe("pollOnce mentions", () => {
  const oldPr = pr({
    number: 99,
    head_sha: newSha,
    created_at: "2025-06-01T00:00:00.000Z",
    updated_at: "2026-01-09T12:00:00.000Z",
  });

  test("@flux-review review is incremental when last-reviewed sha is an ancestor", async () => {
    const q = queue();
    q.setLastReviewed(name, 99, oldSha);
    const reactions: string[] = [];
    const counts = await pollOnce({
      cfg,
      repos: new Map([[name, repo(name, ["develop"])]]),
      gh: {
        listOpenPulls: async () => [oldPr],
        isAncestor: async () => true,
        listTriggerComments: async () => [comment({ key: "issue:1", pr: 99, body: "@flux-review review" })],
        reactEyes: async (_repo, key) => {
          reactions.push(key);
        },
        botLogin: async () => "flux-review[bot]",
      },
      queue: q,
      now,
      startedAt: now(),
    });
    expect(counts.mentions_enqueued).toBe(1);
    expect(q.listByState("queued")[0]?.since_sha).toBe(oldSha);
    expect(reactions).toEqual([]);
  });

  test("@flux-review full review on an old PR enqueues full with since_sha null", async () => {
    const q = queue();
    const counts = await pollOnce({
      cfg,
      repos: new Map([[name, repo(name, ["develop"])]]),
      gh: {
        listOpenPulls: async () => [oldPr],
        listTriggerComments: async () => [comment({ key: "issue:2", pr: 99, body: "please @flux-review full review" })],
        botLogin: async () => "flux-review[bot]",
      },
      queue: q,
      now,
      startedAt: now(),
    });
    // Automatic review is off by default; only the mention spends.
    expect(counts.mentions_enqueued).toBe(1);
    const job = q.listByState("queued")[0];
    expect(job?.pr).toBe(99);
    expect(job?.since_sha).toBeNull();
  });

  for (const [body, since] of [
    ["@flux-review review", oldSha],
    ["@flux-review full review", null],
  ] as const) {
    test(`${body} retries a failed job at the same head`, async () => {
      const q = queue();
      q.setLastReviewed(name, 99, oldSha);
      const failed = q.enqueue({ repo: name, pr: 99, head_sha: newSha, base_ref: "develop", since_sha: oldSha });
      q.transition(failed.job.id, "preparing");
      q.transition(failed.job.id, "failed", "git worktree failed");
      const counts = await pollOnce({
        cfg,
        repos: new Map([[name, repo(name, ["develop"])]]),
        gh: {
          listOpenPulls: async () => [oldPr],
          isAncestor: async () => true,
          listTriggerComments: async () => [comment({ key: "issue:9", pr: 99, body })],
        },
        queue: q,
        now,
        startedAt: now(),
      });
      expect(counts.mentions_enqueued).toBe(1);
      const job = q.listByState("queued")[0];
      expect(job?.id).toBe(failed.job.id);
      expect(job?.since_sha).toBe(since);
      expect(job?.requested_by).toBe("ada");
    });
  }

  test("the same comment is processed once across polls", async () => {
    const q = queue();
    const gh: PollerGitHub = {
      listOpenPulls: async () => [oldPr],
      listTriggerComments: async () => [comment({ key: "issue:4", pr: 99, body: "@flux-review full review" })],
    };
    const deps = { cfg, repos: new Map([[name, repo(name, ["develop"])]]), gh, queue: q, now, startedAt: now() };
    expect((await pollOnce(deps)).mentions_enqueued).toBe(1);
    expect((await pollOnce(deps)).mentions_enqueued).toBe(0);
    expect(q.listByState("queued")).toHaveLength(1);
  });

  test("a bot comment is ignored", async () => {
    const q = queue();
    const counts = await pollOnce({
      cfg,
      repos: new Map([[name, repo(name, ["develop"])]]),
      gh: {
        listOpenPulls: async () => [oldPr],
        listTriggerComments: async () => [
          comment({
            key: "issue:5",
            pr: 99,
            body: "@flux-review full review",
            user: "dependabot[bot]",
            user_type: "Bot",
          }),
        ],
      },
      queue: q,
      now,
      startedAt: now(),
    });
    expect(counts.mentions_ignored).toBe(1);
    expect(q.listByState("queued")).toHaveLength(0);
  });

  test("a full-review mention upgrades a queued nonincremental job and forces full triage", async () => {
    const q = queue();
    q.enqueue({ repo: name, pr: 99, head_sha: newSha, base_ref: "develop" });
    const counts = await pollOnce({
      cfg,
      repos: new Map([[name, repo(name, ["develop"])]]),
      gh: {
        listOpenPulls: async () => [oldPr],
        listTriggerComments: async () => [comment({ key: "issue:6", pr: 99, body: "@flux-review full review" })],
      },
      queue: q,
      now,
      startedAt: now(),
    });
    expect(counts.mentions_enqueued).toBe(1);
    expect(q.listByState("queued")).toHaveLength(1);
    expect(q.listByState("queued")[0]?.since_sha).toBeNull();
    const job = q.claimNext()!;
    expect(job.force_full).toBe(true);
    expect(job.requested_by).toBe("ada");
    const result = await runTriage({
      cfg: { root: resolve(import.meta.dir, "../..") } as GlobalConfig,
      repo: { ...repo(name, ["develop"]), lanes: { correctness: { triggers: ["**"] } } },
      diff: "diff --git a/main.go b/main.go\n--- a/main.go\n+++ b/main.go\n@@ -1 +1 @@\n-old()\n+new()\n",
      forceFull: job.force_full,
      client: { id: "openai", async decide(input) {
        return { tags: [], frontier: false, confidence: 1, usage: { input_tokens: 1, output_tokens: 0 }, probabilities: Object.fromEntries(Object.keys(input.predicates!).map(key => [key, .01])) };
      } },
    });
    expect(result.shape).toBe("full");
    expect(result.selected.map(lane => lane.lane)).toEqual(["correctness"]);
  });

  test("a mention does not enqueue another job for the same PR+head already queued", async () => {
    const q = queue();
    q.enqueue({ repo: name, pr: 99, head_sha: newSha, base_ref: "develop", since_sha: oldSha });
    const counts = await pollOnce({
      cfg,
      repos: new Map([[name, repo(name, ["develop"])]]),
      gh: {
        listOpenPulls: async () => [oldPr],
        listTriggerComments: async () => [comment({ key: "issue:7", pr: 99, body: "@flux-review review" })],
        isAncestor: async () => true,
      },
      queue: q,
      now,
      startedAt: now(),
    });
    expect(counts.mentions_enqueued).toBe(1);
    expect(q.listByState("queued")).toHaveLength(1);
    expect(q.listByState("queued")[0]?.since_sha).toBe(oldSha);
  });

  // Live-mode GitHub fake that records every write the poller makes to a trigger comment.
  function liveGitHub(opts: { pulls?: Record<string, PullRequestInfo[]>; comments: Record<string, TriggerComment[]>; failReact?: string[]; failReply?: string[] }) {
    const writes: string[] = [];
    const replies: string[] = [];
    const gh: PollerGitHub = {
      listOpenPulls: async repoName => opts.pulls?.[repoName] ?? [{ ...oldPr, repo: repoName }],
      isAncestor: async () => true,
      listTriggerComments: async repoName => opts.comments[repoName] ?? [],
      botLogin: async () => "flux-review[bot]",
      reactEyes: async (repoName, key) => {
        if (opts.failReact?.includes(key)) throw new Error("github 502");
        writes.push(`react ${repoName} ${key}`);
      },
      replyToTrigger: async (repoName, prNumber, key, body) => {
        if (opts.failReply?.includes(key)) throw new Error("github 502");
        writes.push(`reply ${repoName}#${prNumber} ${key}`);
        replies.push(body);
        return { id: 1 };
      },
    };
    return { gh, writes, replies };
  }
  const liveDeps = (q: QueueStore, gh: PollerGitHub, names = [name]) => ({
    cfg: { ...cfg, mode: "live" as const },
    repos: new Map(names.map(n => [n, repo(n, ["develop"])] as const)),
    gh, queue: q, now, startedAt: now(),
  });
  // A truthful acknowledgement says queued and not started, and never claims the review is running.
  const expectQueuedOnly = (body: string | undefined) => {
    expect(body).toContain("queued");
    expect(body).toContain("not started yet");
    expect(body!.replace("not started yet", "")).not.toMatch(/\b(running|start\w*|in progress)\b/i);
    expect(body).toContain(newSha.slice(0, 7));
  };

  // The association GitHub reports for an App token is not a permission signal: a member's comment can come back as
  // CONTRIBUTOR. Raw API comments go through the real client mapping into the poller.
  function realTriggerClient(issueComments: unknown[], reviewComments: unknown[] = []) {
    process.env.POLLER_TEST_APP_ID = "99";
    process.env.POLLER_TEST_APP_KEY ??= generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } }).privateKey;
    const calls: string[] = [];
    const client = new GitHubClient({
      cfg: { infisical: { project_id: "x", env: "dev", path: "/x", anthropic_key_env: "A", github_app_id_env: "POLLER_TEST_APP_ID", github_app_private_key_env: "POLLER_TEST_APP_KEY" } },
      apiBase: "https://gh.test",
      now: () => now().getTime(),
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname;
        const method = (init?.method ?? "GET").toUpperCase();
        calls.push(`${method} ${path}`);
        const body = method === "POST" && path.endsWith("/access_tokens") ? { token: "ghs_t", expires_at: "2099-01-01T00:00:00Z" }
          : path.endsWith("/installation") ? { id: 7 }
          : path.endsWith("/issues/comments") ? issueComments
          : path.endsWith("/pulls/comments") ? reviewComments
          : null;
        return body === null ? new Response("unmocked", { status: 599 }) : Response.json(body);
      },
    });
    return { calls, listTriggerComments: (r: string, since: string) => client.listTriggerComments(r, since) };
  }
  const raw = (id: number, pr: number, author_association: string, login: string, type = "User", body = "@flux-review review") => ({
    id, body, html_url: `https://github.com/${name}/pull/${pr}#issuecomment-${id}`, author_association, user: { login, type },
  });
  const pulls = (...numbers: number[]) => ({ [name]: numbers.map(number => ({ ...oldPr, number, head_sha: `${number}`.padEnd(40, "a") })) });

  // case: MAUTH-001
  // case: MAUTH-002
  // case: MAUTH-003
  // case: MAUTH-004
  // case: MAUTH-005
  // case: MAUTH-007
  // case: MAUTH-008
  // case: MAUTH-009
  // case: MAUTH-010
  test("human comments start reviews whatever association GitHub reports; bots are still excluded", async () => {
    const bot = (id: number, association: string) => raw(id, 104, association, "ci-runner", "Bot", "@flux-review full review");
    const real = realTriggerClient(
      [
        raw(6338012824, 99, "CONTRIBUTOR", "alice"),
        raw(2, 100, "NONE", "outside-dev"),
        raw(3, 101, "", "nobody-knows"),
        raw(4, 102, "MANNEQUIN", "someone-new"),
        bot(5, "OWNER"), bot(6, "MEMBER"), bot(7, "CONTRIBUTOR"), bot(8, "NONE"), bot(9, ""),
        raw(10, 104, "OWNER", "helper[bot]"),
      ],
      [{ id: 21, body: "@flux-review full review", pull_request_url: `https://gh.test/repos/${name}/pulls/103`, author_association: "CONTRIBUTOR", user: { login: "alice", type: "User" } }],
    );
    const f = liveGitHub({ comments: {}, pulls: pulls(99, 100, 101, 102, 103, 104) });
    const deps = liveDeps(queue(), { ...f.gh, listTriggerComments: real.listTriggerComments });
    const first = await pollOnce(deps);
    expect(first).toMatchObject({ mentions_enqueued: 5, mentions_ignored: 6 });
    expect(deps.queue.jobBySha(name, 99, `${99}`.padEnd(40, "a"))?.requested_by).toBe("alice");
    expect(deps.queue.jobBySha(name, 103, `${103}`.padEnd(40, "a"))?.requested_by).toBe("alice");
    const queued = deps.queue.listByState("queued").map(j => ({ pr: j.pr, full: j.force_full })).sort((a, b) => a.pr! - b.pr!);
    expect(queued).toEqual([{ pr: 99, full: false }, { pr: 100, full: false }, { pr: 101, full: false }, { pr: 102, full: false }, { pr: 103, full: true }]);
    expect(f.writes).toEqual([
      `react ${name} issue:6338012824`, `reply ${name}#99 issue:6338012824`,
      `react ${name} issue:2`, `reply ${name}#100 issue:2`,
      `react ${name} issue:3`, `reply ${name}#101 issue:3`,
      `react ${name} issue:4`, `reply ${name}#102 issue:4`,
      `react ${name} review:21`, `reply ${name}#103 review:21`,
    ]);
    for (const body of f.replies) expectQueuedOnly(body?.replace(/`\w{7}`/g, `\`${newSha.slice(0, 7)}\``));
    // Acceptance needs no membership or collaborator lookup: only the token and the two comment lists are read.
    expect([...new Set(real.calls)].sort()).toEqual([
      `GET /repos/${name}/installation`, `GET /repos/${name}/issues/comments`, `GET /repos/${name}/pulls/comments`, "POST /app/installations/7/access_tokens",
    ]);
    // The same comments polled again start nothing and acknowledge nothing a second time.
    const second = await pollOnce(deps);
    expect(second).toMatchObject({ mentions_enqueued: 0 });
    expect(deps.queue.listByState("queued")).toHaveLength(5);
    expect(f.writes).toHaveLength(10);
  });

  // case: MAUTH-006
  test("the App's own login is excluded even without a [bot] suffix, case-insensitively", async () => {
    const real = realTriggerClient([raw(1, 99, "MEMBER", "flux-review"), raw(2, 100, "MEMBER", "FlUx-ReViEw"), raw(3, 101, "MEMBER", "flux-reviewer")]);
    const f = liveGitHub({ comments: {}, pulls: pulls(99, 100, 101) });
    const deps = liveDeps(queue(), { ...f.gh, listTriggerComments: real.listTriggerComments, botLogin: async () => "flux-review" });
    expect(await pollOnce(deps)).toMatchObject({ mentions_enqueued: 1, mentions_ignored: 2 });
    expect(deps.queue.listByState("queued").map(j => j.pr)).toEqual([101]);
    expect(f.writes).toEqual([`react ${name} issue:3`, `reply ${name}#101 issue:3`]);
  });

  // case: MAUTH-011
  test("shadow mode queues a CONTRIBUTOR's review but writes nothing to GitHub", async () => {
    const real = realTriggerClient([raw(1, 99, "CONTRIBUTOR", "alice")]);
    const f = liveGitHub({ comments: {}, pulls: pulls(99) });
    const deps = { ...liveDeps(queue(), { ...f.gh, listTriggerComments: real.listTriggerComments }), cfg };
    expect(await pollOnce(deps)).toMatchObject({ mentions_enqueued: 1 });
    expect(f.writes).toEqual([]);
    expect(real.calls.filter(c => c.startsWith("POST") && !c.endsWith("/access_tokens"))).toEqual([]);
  });

  // case: MACK-001
  // case: MACK-002
  // case: MACK-003
  // case: MACK-004
  for (const [key, body, full] of [
    ["issue:1", "@flux-review review", false],
    ["review:2", "@flux-review review", false],
    ["issue:3", "@flux-review full review", true],
    ["review:4", "@flux-review full review", true],
  ] as const) {
    test(`live ${body} as ${key.split(":")[0]} comment: eyes plus a queued reply on that comment, and a queued job`, async () => {
      const q = queue();
      q.setLastReviewed(name, 99, oldSha);
      const f = liveGitHub({ comments: { [name]: [comment({ key, pr: 99, body })] } });
      expect((await pollOnce(liveDeps(q, f.gh))).mentions_enqueued).toBe(1);
      expect(f.writes).toEqual([`react ${name} ${key}`, `reply ${name}#99 ${key}`]);
      expectQueuedOnly(f.replies[0]);
      expect(f.replies[0]).toContain(full ? "full review" : `changes since \`${oldSha.slice(0, 7)}\``);
      const job = q.listByState("queued")[0]!;
      expect([job.head_sha, job.force_full]).toEqual([newSha, full]);
    });
  }

  // case: MACK-005
  test("a mention that re-queues a failed job says the previous run failed and that it is queued again", async () => {
    const q = queue();
    const failed = q.enqueue({ repo: name, pr: 99, head_sha: newSha, base_ref: "develop" }).job;
    q.transition(failed.id, "preparing");
    q.transition(failed.id, "failed", "git worktree failed");
    const f = liveGitHub({ comments: { [name]: [comment({ key: "issue:5", pr: 99, body: "@flux-review review" })] } });
    await pollOnce(liveDeps(q, f.gh));
    expect(q.get(failed.id)?.state).toBe("queued");
    expect(f.writes).toEqual([`react ${name} issue:5`, `reply ${name}#99 issue:5`]);
    expectQueuedOnly(f.replies[0]);
    expect(f.replies[0]).toContain("failed");
  });

  // case: MACK-006
  test("full review on a queued incremental job upgrades it and says it is still queued", async () => {
    const q = queue();
    const queued = q.enqueue({ repo: name, pr: 99, head_sha: newSha, base_ref: "develop", since_sha: oldSha }).job;
    const f = liveGitHub({ comments: { [name]: [comment({ key: "issue:6", pr: 99, body: "@flux-review full review" })] } });
    await pollOnce(liveDeps(q, f.gh));
    expect(q.get(queued.id)).toMatchObject({ state: "queued", force_full: true, since_sha: null });
    expect(f.writes).toEqual([`react ${name} issue:6`, `reply ${name}#99 issue:6`]);
    expectQueuedOnly(f.replies[0]);
    expect(f.replies[0]).toContain("full review");
  });

  // case: MACK-007
  test("comments from bots or from the App itself get no reaction, no reply and no job", async () => {
    const q = queue();
    const f = liveGitHub({
      comments: {
        [name]: [
          comment({ key: "issue:7", pr: 99, body: "@flux-review review", user: "renovate", user_type: "Bot" }),
          comment({ key: "issue:8", pr: 99, body: "@flux-review full review", user: "helper[bot]", user_type: "User" }),
          comment({ key: "issue:9", pr: 99, body: "@flux-review full review", user: "Flux-Review[BOT]", user_type: "User" }),
        ],
      },
    });
    expect((await pollOnce(liveDeps(q, f.gh))).mentions_ignored).toBe(3);
    expect(f.writes).toEqual([]);
    expect(q.listByState("queued")).toHaveLength(0);
  });

  // case: MACK-008
  test("reused active and completed reviews reply with existing review links without changing jobs", async () => {
    const q = queue();
    const running = q.enqueue({ repo: name, pr: 99, head_sha: newSha, base_ref: "develop" }).job;
    q.transition(running.id, "preparing");
    const otherHead = "f".repeat(40);
    const done = q.enqueue({ repo: name, pr: 98, head_sha: otherHead, base_ref: "develop" }).job;
    q.transition(done.id, "preparing");
    q.transition(done.id, "reviewing");
    q.complete(done.id, { schema_version: 1, review: { schema_version: 1, job_id: done.id, head_sha: otherHead, walkthrough: ["w"], lanes: [], findings: [], dropped: [] }, summary_markdown: "s", completed_at: now().toISOString() });
    const f = liveGitHub({
      pulls: { [name]: [oldPr, { ...oldPr, number: 98, head_sha: otherHead }] },
      comments: {
        [name]: [
          comment({ key: "issue:9", pr: 99, body: "@flux-review review" }),
          comment({ key: "issue:10", pr: 99, body: "@flux-review full review" }),
          comment({ key: "issue:11", pr: 98, body: "@flux-review review" }),
        ],
      },
    });
    expect((await pollOnce(liveDeps(q, f.gh))).mentions_enqueued).toBe(3);
    expect(f.replies[0]).toContain(`/reviews/${running.id}`);
    expect(f.replies[2]).toContain(`/reviews/${done.id}`);
    expect(q.get(running.id)?.state).toBe("preparing");
    expect(q.get(done.id)?.state).toBe("completed");
  });

  // case: MACK-009
  test("shadow mode queues the job but writes no reaction or reply", async () => {
    const q = queue();
    const f = liveGitHub({ comments: { [name]: [comment({ key: "issue:12", pr: 99, body: "@flux-review full review" })] } });
    expect((await pollOnce({ ...liveDeps(q, f.gh), cfg })).mentions_enqueued).toBe(1);
    expect(f.writes).toEqual([]);
    expect(q.listByState("queued")).toHaveLength(1);
  });

  // case: MACK-010
  test("polling the same accepted comment again does not react or reply a second time", async () => {
    const q = queue();
    const f = liveGitHub({ comments: { [name]: [comment({ key: "review:13", pr: 99, body: "@flux-review full review" })] } });
    await pollOnce(liveDeps(q, f.gh));
    await pollOnce(liveDeps(q, f.gh));
    expect(f.writes).toEqual([`react ${name} review:13`, `reply ${name}#99 review:13`]);
    expect(q.listByState("queued")).toHaveLength(1);
  });

  // case: MACK-012
  test("forced full review on a completed head queues a new run and keeps the old result", async () => {
    const q = queue();
    const done = q.enqueue({ repo: name, pr: 99, head_sha: newSha, base_ref: "develop" }).job;
    q.transition(done.id, "preparing");
    q.transition(done.id, "reviewing");
    q.complete(done.id, { schema_version: 1, review: { schema_version: 1, job_id: done.id, head_sha: newSha, walkthrough: ["w"], lanes: [], findings: [], dropped: [] }, summary_markdown: "old", completed_at: now().toISOString() });
    const other = "acme/other";
    const f = liveGitHub({
      comments: {
        [name]: [
          comment({ key: "issue:20", pr: 99, body: "@flux-review full review --force" }),
          comment({ key: "issue:21", pr: 99, body: "@flux-review review" }),
        ],
        [other]: [comment({ key: "review:22", pr: 99, body: "@flux-review full review" })],
      },
    });
    const counts = await pollOnce(liveDeps(q, f.gh, [name, other]));
    expect(counts).toMatchObject({ mentions_enqueued: 3, mentions_ignored: 0 });
    const rerun = q.jobBySha(name, 99, newSha)!;
    expect(rerun).toMatchObject({ state: "queued", force_full: true, since_sha: null });
    expect(rerun.id).not.toBe(done.id);
    expect(q.get(done.id)?.state).toBe("completed");
    expect(q.resultFor(done.id)?.summary_markdown).toBe("old");
    expect(rerun.requested_by).toBe("ada");
    expect(f.replies[1]).toContain(`/reviews/${rerun.id}`);
    expectQueuedOnly(f.replies[0]);
    expect(f.replies[0]).toContain("new full review");
  });

  test("a mention whose queue change throws is logged and the poll goes on", async () => {
    const q = queue();
    const logs: string[] = [];
    const f = liveGitHub({
      comments: {
        [name]: [
          comment({ key: "issue:23", pr: 99, body: "@flux-review full review" }),
          comment({ key: "issue:24", pr: 100, body: "@flux-review full review" }),
        ],
      },
      pulls: { [name]: [oldPr, { ...oldPr, number: 100, head_sha: "d".repeat(40) }] },
    });
    const enqueue = q.enqueue.bind(q);
    q.enqueue = input => {
      if (input.pr === 99) throw new Error("disk full");
      return enqueue(input);
    };
    const counts = await pollOnce({ ...liveDeps(q, f.gh), log: (m: string) => logs.push(m) });
    expect(counts).toMatchObject({ mentions_enqueued: 1, mentions_ignored: 1 });
    expect(logs).toContain("mention issue:23: disk full");
    expect(f.writes).toEqual([`react ${name} issue:24`, `reply ${name}#100 issue:24`]);
    expect(q.commentsSince(name)).not.toBeNull();
  });

  // case: MACK-011
  test("a failed reaction or reply keeps the queued job and the poll goes on to later comments and repositories", async () => {
    const q = queue();
    const other = "acme/other";
    const f = liveGitHub({
      pulls: { [name]: [oldPr, { ...oldPr, number: 100, head_sha: "d".repeat(40) }] },
      comments: {
        [name]: [
          comment({ key: "issue:14", pr: 99, body: "@flux-review full review" }),
          comment({ key: "issue:15", pr: 100, body: "@flux-review full review" }),
        ],
        [other]: [comment({ key: "issue:16", pr: 99, body: "@flux-review full review" })],
      },
      failReact: ["issue:14"],
      failReply: ["issue:14", "issue:15"],
    });
    const counts = await pollOnce(liveDeps(q, f.gh, [name, other]));
    expect(counts.mentions_enqueued).toBe(3);
    expect(q.listByState("queued").map(j => `${j.repo}#${j.pr}`).sort()).toEqual([`${name}#100`, `${name}#99`, `${other}#99`]);
    expect(f.writes).toEqual([`react ${name} issue:15`, `react ${other} issue:16`, `reply ${other}#99 issue:16`]);
    // The failure does not make a later poll acknowledge again.
    await pollOnce(liveDeps(q, f.gh, [name, other]));
    expect(f.writes).toHaveLength(3);
  });

  test("live mention stores the acknowledgement comment on the job", async () => {
    const q = queue();
    const f = liveGitHub({
      comments: { [name]: [comment({ key: "issue:9", pr: 99, body: "@flux-review review" })] },
    });
    await pollOnce(liveDeps(q, f.gh));
    const job = q.listByState("queued")[0];
    expect(job?.head_ref).toBe("feature");
    expect(job?.ack_comment_id).toBe(1);
    expect(job?.ack_comment_kind).toBe("issue");
    expect(job?.ack_body).toContain("queued");
  });
});

describe("runPoller", () => {
  test("a failed poll is reported and polling continues", async () => {
    const q = queue();
    const ac = new AbortController();
    let calls = 0;
    const errors: string[] = [];
    const gh = {
      listOpenPulls: async () => {
        calls++;
        if (calls === 1) throw new Error("github 502");
        ac.abort();
        return [pr({ number: 9, head_sha: "okokokokokokokokokok", updated_at: "2026-01-10T00:00:00.000Z" })];
      },
    };
    await runPoller(
      { cfg: { ...autoCfg, poll_interval_s: 0 }, repos: new Map([[name, repo(name, ["develop"])]]), gh, queue: q, now },
      ac.signal,
      e => errors.push(e.message),
    );
    expect(errors).toEqual(["github 502"]);
    expect(calls).toBe(2);
    expect(q.listByState("queued")).toHaveLength(1);
  });
});
