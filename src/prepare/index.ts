import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { laneFile, mirrorDir, runDir } from "../lib/config.ts";
import { validateManifest } from "../lib/schema.ts";
import type { CheckSummary, GlobalConfig, Job, Manifest, ManifestLane, PullRequestInfo, RepoConfig } from "../lib/types.ts";
import { assertInsideWorkDir } from "../janitor/index.ts";
import { collectDiff, filterPatchByPaths, parseDiffHunks, type ChangedFile } from "./diff.ts";
import { isDenied, redactWithGitleaks, trustedDropReason } from "./egress.ts";
import { ensureStaticLane, routeLanes } from "./manifest.ts";
import {
  addDetachedWorktree,
  ensureCommit,
  ensureMirror,
  fetchBranch,
  fetchJobRefs,
  mergeBaseOf,
  mergeBaseSha,
  removeDetachedWorktree,
  resolveCommit,
  runGit,
  type GitAuth,
} from "./mirror.ts";
import { renderPacket, renderPrMd, renderPrePrMd, type OmittedFile } from "./packets.ts";
import { renderPrompt } from "./prompts.ts";

/** Preparation refusal with a bounded, sanitized reason code (no paths, commands, or stderr). */
export class PrepareFailure extends Error {
  override name = "PrepareFailure";
  constructor(readonly reason: "head_unavailable" | "base_unavailable" | "merge_base_missing") {
    super(reason);
  }
}

export type PrePrTarget = Pick<Job, "id" | "repo" | "head_sha" | "base_ref" | "title"> & { base_sha: string };

export interface PreparedJob {
  jobId: string;
  runDir: string;
  manifest: Manifest;
}

export async function teardownWorktree(cfg: Pick<GlobalConfig, "work_dir">, job: string): Promise<void> {
  const rd = runDir(cfg, job);
  const tree = join(rd, "tree");
  let repo: string | undefined;
  const manifestPath = join(rd, "manifest.json");
  if (existsSync(manifestPath)) {
    const raw: unknown = await Bun.file(manifestPath).json();
    if (raw && typeof raw === "object" && "repo" in raw && typeof raw.repo === "string") repo = raw.repo;
  }
  if (repo) {
    const gitDir = mirrorDir(cfg, repo);
    if (existsSync(gitDir)) await removeDetachedWorktree(gitDir, tree);
  }
  if (existsSync(tree)) {
    assertInsideWorkDir(cfg.work_dir, tree);
    await rm(tree, { recursive: true, force: true });
  }
}

export async function prepareJob(input: {
  cfg: GlobalConfig;
  repo: RepoConfig;
  checks: CheckSummary[];
  auth?: GitAuth;
  root?: string;
  /** When set, `diff.patch` is `since_sha..head` instead of merge-base..head. */
  since_sha?: string | null;
} & ({ pr: PullRequestInfo; prePr?: undefined; base_sha: string | null; /** The queue job id; it names the run directory, so each run keeps its own evidence. */ job_id: string } | { pr?: undefined; prePr: PrePrTarget })): Promise<PreparedJob> {
  const { cfg, repo, checks, auth } = input;
  const promptRoot = input.root ?? cfg.root;
  const gitDir = await ensureMirror(cfg, repo, auth);
  let id: string;
  let headSha: string;
  let baseSha: string;
  let baseRef: string;
  let prNumber: number | null;
  let description: string;
  if (input.pr) {
    const pr = input.pr;
    id = input.job_id;
    await fetchJobRefs(gitDir, pr, auth);
    headSha = await resolveCommit(gitDir, pr.head_sha);
    if (headSha !== pr.head_sha) throw new Error(`head_sha ${pr.head_sha} resolved to ${headSha}`);
    if (input.base_sha !== null) {
      // The base pinned at admission, never the branch tip at preparation time.
      if (!(await ensureCommit(gitDir, input.base_sha, auth))) throw new PrepareFailure("base_unavailable");
      const mb = await mergeBaseOf(gitDir, input.base_sha, headSha);
      if (!mb) throw new PrepareFailure("merge_base_missing");
      baseSha = mb;
    } else {
      // Legacy rows admitted before base pinning.
      baseSha = await mergeBaseSha(gitDir, pr.base_ref, headSha);
    }
    baseRef = pr.base_ref;
    prNumber = pr.number;
    description = renderPrMd(pr, checks);
  } else {
    // Pre-PR: only the pinned commits matter. Branch tips may have moved since submission; they are never consulted.
    const t = input.prePr;
    id = t.id;
    await fetchBranch(gitDir, t.base_ref, auth);
    if (!(await ensureCommit(gitDir, t.head_sha, auth))) throw new PrepareFailure("head_unavailable");
    if (!(await ensureCommit(gitDir, t.base_sha, auth))) throw new PrepareFailure("base_unavailable");
    const mb = await mergeBaseOf(gitDir, t.base_sha, t.head_sha);
    if (!mb) throw new PrepareFailure("merge_base_missing");
    headSha = t.head_sha;
    baseSha = mb;
    baseRef = t.base_ref;
    prNumber = null;
    description = renderPrePrMd(t);
  }
  const rd = runDir(cfg, id);

  try {
    await addDetachedWorktree(gitDir, join(rd, "tree"), headSha);
    const diffBase = input.since_sha ? await resolveCommit(gitDir, input.since_sha) : baseSha;
    const { files, patch } = await collectDiff(gitDir, diffBase, headSha);
    const firstFinder = cfg.stages?.finders.models[0];
    const laneModel = { model: firstFinder?.model ?? "refuseless/deepseek-v4.1-flash-fast", thinking: firstFinder?.thinking ?? ("low" as const) };
    const routed = routeLanes(repo, files.map(f => f.path), laneModel);

    await mkdir(join(rd, "packets"), { recursive: true });
    await mkdir(join(rd, "prompts"), { recursive: true });
    await mkdir(join(rd, "schemas"), { recursive: true });
    await mkdir(join(rd, "notes"), { recursive: true });

    const coordinatorSrc = join(promptRoot, "prompts/coordinator.md");
    if (existsSync(coordinatorSrc)) {
      await Bun.write(join(rd, "coordinator.md"), await Bun.file(coordinatorSrc).text());
    }
    const schemaSrc = join(cfg.root, "schemas/findings.schema.json");
    if (!existsSync(schemaSrc)) throw new Error(`missing ${schemaSrc}`);
    await Bun.write(join(rd, "schemas/findings.schema.json"), laneOutputSchema(await Bun.file(schemaSrc).text()));

    const filteredPatch = filterPatchByPaths(patch, p => !isDenied(p, repo.deny_paths));
    await Bun.write(join(rd, "pr.md"), description);

    const gl = await materializeGitleaksConfig(gitDir, baseSha, repo.gitleaks_config);
    try {
      const redactedDiff = await redactWithGitleaks(filteredPatch, gl?.path ?? null);
      await Bun.write(join(rd, "diff.patch"), redactedDiff.content);
      await Bun.write(join(rd, "diff-hunks.json"), JSON.stringify(parseDiffHunks(redactedDiff.content), null, 2) + "\n");
      const lanes: ManifestLane[] = [];
      for (const r of routed) {
        if (r.status === "skipped" || r.agent === undefined || r.model === undefined || r.thinking === undefined || r.task_agent === undefined) {
          lanes.push({ id: r.id, lane: r.lane, status: "skipped", skip_reason: r.skip_reason });
          continue;
        }
        const byPath: Record<string, ChangedFile> = {};
        for (const f of files) byPath[f.path] = f;
        const omitted: OmittedFile[] = [];
        const kept: ChangedFile[] = [];
        for (const p of r.matched_files) {
          const reason = trustedDropReason(p, repo);
          if (reason) omitted.push({ path: p, reason });
          else if (byPath[p]) kept.push(byPath[p]!);
        }
        const keepSet: Record<string, true> = {};
        for (const f of kept) keepSet[f.path] = true;
        const lanePatch = filterPatchByPaths(patch, p => keepSet[p] === true);

        let packet = renderPacket({
          repo: repo.name,
          pr: prNumber,
          baseSha,
          headSha,
          laneId: r.id,
          files: kept,
          patch: lanePatch,
          checks,
          omitted,
        });
        const leaked = await redactWithGitleaks(packet, gl?.path ?? null);
        packet = leaked.content;
        const file = laneFile(r.id);
        await Bun.write(join(rd, "packets", `${file}.md`), packet);
        await Bun.write(
          join(rd, "prompts", `${file}.md`),
          await renderPrompt({
            root: promptRoot,
            lane: r.lane,
            id: r.id,
            repo,
          }),
        );
        lanes.push({
          id: r.id,
          lane: r.lane,
          status: "run",
          agent: r.agent,
          model: r.model,
          thinking: r.thinking,
          task_agent: r.task_agent,
          task: `prompts/${file}.md`,
          packet: `packets/${file}.md`,
          output_schema: "schemas/findings.schema.json",
          redacted: leaked.redacted,
          matched_files: r.matched_files,
        });
      }

      const manifest: Manifest = {
        schema_version: 1,
        job_id: id,
        repo: repo.name,
        pr: prNumber,
        head_sha: headSha,
        base_sha: baseSha,
        base_ref: baseRef,
        created_at: new Date().toISOString(),
        max_inline: repo.max_inline,
        lanes: ensureStaticLane(lanes),
      };
      const v = await validateManifest(manifest);
      if (!v.ok) throw new Error(`manifest invalid: ${v.errors.join("; ")}`);
      await Bun.write(join(rd, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
      return { jobId: id, runDir: rd, manifest };
    } finally {
      if (gl) await gl.cleanup();
    }
  } catch (err) {
    await teardownWorktree(cfg, id).catch(() => {});
    throw err;
  }
}

async function materializeGitleaksConfig(
  gitDir: string,
  baseSha: string,
  rel: string | null,
): Promise<{ path: string; cleanup: () => Promise<void> } | null> {
  if (!rel) return null;
  const r = await runGit(["show", `${baseSha}:${rel}`], { cwd: gitDir, allowFail: true });
  if (r.code !== 0 || r.stdout.length === 0) return null;
  const dir = await mkdtemp(join(tmpdir(), "open-review-bot-glcfg-"));
  const path = join(dir, "gitleaks.toml");
  await Bun.write(path, r.stdout);
  return { path, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/**
 * The run-dir copy is what the coordinator passes as a task `outputSchema`. Codex (gpt-6-luna) answers a
 * subagent whose output schema carries top-level `$schema`/`$id`/`title` with empty `length` responses until
 * retries run out, so those keys are dropped here. Validation keeps using the full schema in `schemas/`.
 */
export function laneOutputSchema(text: string): string {
  const { $schema: _s, $id: _i, title: _t, ...rest } = JSON.parse(text) as Record<string, unknown>;
  return JSON.stringify(rest, null, 2) + "\n";
}
