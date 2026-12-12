import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReviewService, type ReviewService } from "../api/service.ts";
import { sha256Hex } from "../lib/config.ts";
import type { GlobalConfig, HttpConfig, Identity, RepoConfig, Review, ReviewFinding } from "../lib/types.ts";
import { resolveCommit, runGit } from "../prepare/mirror.ts";
import { QueueStore } from "../queue/store.ts";
import { createHttpHandler, type HttpHandler } from "./server.ts";

// A real review service, store and HTTP handler over a local git origin. Nothing here talks to GitHub.

const ID = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false"];

export const REPO_A = "acme/alpha";
export const REPO_B = "acme/bravo";
export const TOKENS = {
  writer: "fr_writer_7f3a9c1e5b2d4f60a8e1",
  reader: "fr_reader_2b8d0f4c6e1a3957d0c2",
  submitOnly: "fr_submit_9e1c3a5f7b2d4068e4a6",
  bravo: "fr_bravo_4d6f8a0c2e4b6d8f0a1c",
  sam: "fr_sam_6c8e0a2d4f6b8c0e2a4d",
  both: "fr_both_8c0e2a4d6f1b3957c2e4",
} as const;

export async function commit(dir: string, file: string, body = `${file}\n`): Promise<string> {
  await writeFile(join(dir, file), body);
  await runGit(["add", file], { cwd: dir });
  await runGit([...ID, "commit", "-m", file], { cwd: dir });
  return resolveCommit(dir, "HEAD");
}

export function globalConfig(work_dir: string, http: HttpConfig): GlobalConfig {
  return {
    root: join(import.meta.dir, "..", ".."), mode: "shadow", pipeline: "v2", work_dir, state_db: join(work_dir, "state.db"),
    omp: { binary: "omp", profile: "review", v2_profile: "flux-review", coordinator_model: "anthropic-credits/claude-opus-5-5", coordinator_thinking: "low" },
    infisical: { project_id: "p", env: "prod", path: "/flux-review", anthropic_key_env: "A", github_app_id_env: "B", github_app_private_key_env: "C" },
    concurrency: 2, omp_process_limit: 4, poll_interval_s: 60, coordinator_timeout_min: 30,
    retention: { run_days: 30, work_size_cap_gb: 20 },
    http,
  };
}

export const httpConfig = (over: Partial<HttpConfig> = {}): HttpConfig => ({
  hostname: "127.0.0.1", port: 0, public_origin: "https://review.example.test", dev_insecure_http: false,
  session_ttl_s: 600, max_body_bytes: 4096, max_active_pre_pr: 20, ...over,
});

export type World = {
  root: string;
  origin: string;
  cfg: GlobalConfig;
  repos: Map<string, RepoConfig>;
  queue: QueueStore;
  service: ReviewService;
  identities: Identity[];
  logs: string[];
  clock: { now: Date };
  handler: HttpHandler;
  /** main's first commit, the feature branch heads, and a later main commit that does not contain them. */
  base: string;
  feat: string;
  feat2: string;
  mainLater: string;
  close(): Promise<void>;
};

/** Origin: main = base -> mainLater; feat = base -> feat; feat2 = base -> feat2. Both repositories clone the same origin. */
export async function makeWorld(http: HttpConfig = httpConfig()): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), "flux-http-"));
  const origin = join(root, "origin");
  await runGit(["init", "--initial-branch=main", origin]);
  const base = await commit(origin, "base.txt");
  await runGit(["checkout", "-b", "feat"], { cwd: origin });
  const feat = await commit(origin, "feat.txt");
  await runGit(["checkout", "-b", "feat2", "main"], { cwd: origin });
  const feat2 = await commit(origin, "feat2.txt");
  await runGit(["checkout", "main"], { cwd: origin });
  const mainLater = await commit(origin, "later.txt");
  const repo = (name: string): RepoConfig => ({
    name, pack: "go", base_branches: ["main"], clone_url: origin, max_inline: 15, gitleaks_config: null, deny_paths: [], lanes: {},
  });
  const repos = new Map([[REPO_A, repo(REPO_A)], [REPO_B, repo(REPO_B)]]);
  const cfg = globalConfig(join(root, "work"), http);
  const queue = new QueueStore(":memory:", 2);
  const logs: string[] = [];
  const log = (m: string) => logs.push(m);
  const service = createReviewService({ cfg, repos, queue, log });
  const identities: Identity[] = [
    { name: "writer", token_sha256: sha256Hex(TOKENS.writer), repos: { [REPO_A]: { read: true, submit: true } } },
    { name: "reader", token_sha256: sha256Hex(TOKENS.reader), repos: { [REPO_A]: { read: true, submit: false } } },
    // Constructed directly: configuration parsing would already make this grant inert.
    { name: "submit-only", token_sha256: sha256Hex(TOKENS.submitOnly), repos: { [REPO_A]: { read: false, submit: true } } },
    { name: "bravo", token_sha256: sha256Hex(TOKENS.bravo), repos: { [REPO_B]: { read: true, submit: true } } },
    { name: "sam", token_sha256: sha256Hex(TOKENS.sam), repos: { [REPO_A]: { read: true, submit: true } } },
    { name: "both", token_sha256: sha256Hex(TOKENS.both), repos: { [REPO_A]: { read: true, submit: true }, [REPO_B]: { read: true, submit: true } } },
  ];
  const clock = { now: new Date("2026-10-22T10:00:00Z") };
  const handler = createHttpHandler({ http, identities, repos, service, queue, workDir: cfg.work_dir, now: () => clock.now, log });
  return {
    root, origin, cfg, repos, queue, service, identities, logs, clock, handler, base, feat, feat2, mainLater,
    close: async () => { queue.close(); await rm(root, { recursive: true, force: true }); },
  };
}

export const finding = (title: string, extra: Partial<ReviewFinding> = {}): ReviewFinding => ({
  priority: "P2", category: "correctness", file: "feat.txt", line: 1, title, body: "Body.", fix: "Fix.",
  evidence: "feat", agent_prompt: "Prompt.", lanes: ["core"], ...extra,
});

/** Drive a stored job through the worker's state path to `completed` with a stored result. */
export function completeJob(w: World, jobId: string, findings: ReviewFinding[] = [finding("A finding")], summary = "## Review\n\nAll findings.\n"): Review {
  const job = w.queue.get(jobId)!;
  w.queue.transition(jobId, "preparing");
  w.queue.transition(jobId, "reviewing");
  const review: Review = { schema_version: 1, job_id: jobId, head_sha: job.head_sha, walkthrough: ["Walkthrough."], lanes: [], findings, dropped: [] };
  w.queue.complete(jobId, { schema_version: 1, review, summary_markdown: summary, completed_at: w.clock.now.toISOString() });
  return review;
}

export function failJob(w: World, jobId: string, reason: string): void {
  w.queue.transition(jobId, "preparing");
  w.queue.transition(jobId, "failed", reason);
}
