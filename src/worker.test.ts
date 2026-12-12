import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker, usesCoordinatorTerminal, withBaseWorktree } from "./worker.ts";
import { QueueStore } from "./queue/store.ts";
import { fingerprint } from "./post/fingerprint.ts";
import type { GlobalConfig, Manifest, RepoConfig, Review } from "./lib/types.ts";

// Operator-required case: base checkout exists during review and is unregistered afterward,
// including a throwing review and cancellation.
test("base worktree is available at the manifest revision and removed on success, throw, and abort", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-base-"));
  const git = async (...args: string[]) => {
    const proc = Bun.spawn(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (status !== 0) throw new Error(stderr);
    return stdout.trim();
  };
  try {
    await git("init", "--bare", "mirror.git");
    await git("clone", "mirror.git", "seed");
    await writeFile(join(root, "seed", "revision.txt"), "base revision");
    await git("-C", "seed", "add", ".");
    await git("-C", "seed", "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "base");
    await git("-C", "seed", "push", "origin", "HEAD");
    const sha = await git("-C", "seed", "rev-parse", "HEAD");
    const runDir = join(root, "run");
    await mkdir(join(runDir, "tree"), { recursive: true });
    const paths = new Set<string>();
    for (const outcome of ["success", "throw", "abort"] as const) {
      let basePath: string | undefined;
      const failure = new Error("pipeline failed");
      const review = withBaseWorktree(join(root, "mirror.git"), runDir, sha, () => {}, async baseDir => {
        expect(baseDir).toBeDefined();
        basePath = baseDir!;
        expect(paths.has(basePath)).toBe(false);
        paths.add(basePath);
        expect(await readFile(join(basePath, "revision.txt"), "utf8")).toBe("base revision");
        if (outcome === "throw") throw failure;
        if (outcome === "abort") {
          const controller = new AbortController();
          controller.abort(failure);
          controller.signal.throwIfAborted();
        }
        return "reviewed";
      });
      if (outcome === "success") expect(await review).toBe("reviewed");
      else await expect(review).rejects.toBe(failure);
      expect(existsSync(basePath!)).toBe(false);
      expect(await git("--git-dir=mirror.git", "worktree", "list", "--porcelain")).not.toContain(basePath!);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("base creation failure logs and still runs review without a base checkout", async () => {
  const events: string[] = [];
  const result = await withBaseWorktree("mirror", "run", "base-sha", message => events.push(message), async baseDir => {
    expect(baseDir).toBeUndefined();
    events.push("review");
    return "completed";
  }, {
    add: async () => { throw new Error("cannot create checkout"); },
    remove: async () => { events.push("removed"); },
  });
  expect(result).toBe("completed");
  expect(events).toEqual(["base worktree unavailable: cannot create checkout", "review", "removed"]);
});

test("pipeline v2 never uses a coordinator terminal", () => {
  expect(usesCoordinatorTerminal("v2")).toBe(false);
  expect(usesCoordinatorTerminal("v1")).toBe(false);
  expect(usesCoordinatorTerminal(undefined)).toBe(false);
});

test("incremental review keeps failing commit status when only P0/P1 finding is deduped", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-dedupe-status-"));
  const queue = new QueueStore(join(root, "state.db"), 1);
  try {
    const baseSha = "a".repeat(40);
    const headSha = "b".repeat(40);
    const { job } = queue.enqueue({
      repo: "acme/app",
      pr: 12,
      head_sha: headSha,
      base_sha: baseSha,
      base_ref: "develop",
      head_ref: "feat",
      title: "Fix",
      since_sha: baseSha,
    });
    queue.claimNext();
    queue.transition(job.id, "reviewing");

    const runDir = join(root, "runs", job.id);
    await mkdir(join(runDir, "tree", "src"), { recursive: true });
    await writeFile(join(runDir, "tree", "src", "app.ts"), "const x = unsafe();\n");

    const manifest: Manifest = {
      schema_version: 1,
      job_id: job.id,
      repo: "acme/app",
      pr: 12,
      head_sha: headSha,
      base_sha: baseSha,
      base_ref: "develop",
      created_at: new Date().toISOString(),
      max_inline: 10,
      lanes: [{
        id: "correctness",
        lane: "correctness",
        status: "run",
        agent: "lane-trusted",
        model: "fake/ok",
        thinking: "low",
        task_agent: "lane-trusted--correctness--fake--ok",
        task: "prompts/correctness.md",
        packet: "packets/correctness.md",
        output_schema: "schemas/findings.schema.json",
        redacted: false,
        matched_files: ["src/app.ts"],
      }],
    };
    const finding = {
      priority: "P0" as const,
      category: "correctness" as const,
      effort: "quick" as const,
      file: "src/app.ts",
      line: 1,
      title: "Unsafe call",
      body: "Bad call",
      fix: "Use safe()",
      evidence: "const x = unsafe();",
      agent_prompt: "Replace unsafe() with safe().",
      lanes: ["correctness"],
    };
    const review: Review = {
      schema_version: 1,
      job_id: job.id,
      head_sha: headSha,
      walkthrough: ["Calls unsafe()"],
      lanes: [{ id: "correctness", status: "completed", raw_findings: 1 }],
      findings: [finding],
      dropped: [],
    };
    await writeFile(join(runDir, "manifest.json"), JSON.stringify(manifest));
    await writeFile(join(runDir, "review.json"), JSON.stringify(review));
    await writeFile(join(runDir, "diff-hunks.json"), JSON.stringify({ "src/app.ts": [[1, 1]] }));

    const fp = fingerprint(finding.file, finding.line, finding.title);
    const statuses: Array<{ state: string; description: string }> = [];
    const postedComments: number[] = [];
    const gh = {
      getPull: async () => ({
        repo: "acme/app",
        number: 12,
        title: "Fix",
        body: "",
        author: "dev",
        draft: false,
        closed: false,
        base_ref: "develop",
        head_ref: "feat",
        base_sha: baseSha,
        head_sha: headSha,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        html_url: "https://github.com/acme/app/pull/12",
      }),
      isAncestor: async () => true,
      listPullReviewComments: async () => [{
        user: "open-review-bot[bot]",
        path: "src/app.ts",
        line: 1,
        start_line: null,
        body: `**open-review-bot**\n<!-- open-review-bot:fp=${fp} -->\nUnsafe call`,
      }],
      listPullReviews: async () => [],
      botLogin: async () => "open-review-bot[bot]",
      createPullReview: async (_r: string, _p: number, input: { comments: unknown[] }) => {
        postedComments.push(input.comments.length);
        return { id: 101 };
      },
      listReviewCommentIds: async () => [],
      createIssueComment: async () => ({ id: 202 }),
      createCommitStatus: async (_r: string, _s: string, state: string, description: string) => {
        statuses.push({ state, description });
      },
    };
    const repos = new Map<string, RepoConfig>([[
      "acme/app",
      {
        name: "acme/app",
        pack: "react-ts",
        base_branches: ["develop"],
        review_status: true,
        clone_url: "https://github.com/acme/app.git",
        max_inline: 10,
        gitleaks_config: null,
        deny_paths: [],
        lanes: {},
      },
    ]]);
    const cfg = {
      mode: "live",
      work_dir: root,
      state_db: join(root, "state.db"),
      coordinator_timeout_min: 10,
      auto_review: false,
      retention: { runs_days: 7, sessions_days: 7 },
    } as unknown as GlobalConfig;

    const logs: string[] = [];
    const worker = new Worker({ cfg, repos, queue, gh: gh as never, log: m => logs.push(m) });
    worker.recover(new AbortController().signal);
    await worker.drain();

    expect(postedComments).toEqual([0]);
    expect(statuses).toEqual([{ state: "failure", description: "open-review-bot: 1 blocking finding" }]);
  } finally {
    queue.close();
    await rm(root, { recursive: true, force: true });
  }
});
