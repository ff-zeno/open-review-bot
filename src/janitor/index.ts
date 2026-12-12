import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { evalSummaryPath, mirrorDir, runDir, sessionDir } from "../lib/config.ts";
import type { GlobalConfig, Job, JobState, RepoConfig } from "../lib/types.ts";
import { deleteMirror, pruneAndGcMirror, removeDetachedWorktree } from "../prepare/mirror.ts";
import type { QueueStore } from "../queue/store.ts";

/** Small files later steps and compacted remains still need. Everything else in a run dir is scratch. */
export const KEEP_RUN_FILES: Record<string, true> = {
  "review.json": true,
  "manifest.json": true,
  "diff-hunks.json": true,
  "triage.json": true,
  "route.json": true,
  "review.md": true,
  "pr.md": true,
  "pipeline-timings.json": true,
  "finders": true,
};

function keepRunEntry(name: string): boolean {
  return KEEP_RUN_FILES[name] === true || name.endsWith(".jsonl");
}


const FINAL: Record<JobState, boolean> = {
  queued: false,
  preparing: false,
  reviewing: false,
  completed: true,
  failed: true,
  skipped: true,
  unavailable: true,
};

export interface JanitorReport {
  removedTrees: string[];
  prunedRuns: string[];
  gcMirrors: string[];
  workBytes: number;
  workSizeCapBytes: number;
  overCap: boolean;
  unconfiguredMirrors: string[];
  deletedMirrors: string[];
  abandoned: string[];
  cleanedScratch: string[];
}

export interface JanitorOpts {
  queue: QueueStore;
  inflightJobIds?: Iterable<string>;
  repos: Map<string, RepoConfig>;
  now?: Date;
}

/** Refuse any delete whose resolved path is not strictly inside work_dir. */
export function assertInsideWorkDir(workDir: string, target: string): void {
  const root = resolve(workDir);
  const path = resolve(target);
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (path === root) throw new Error(`refusing to operate on work_dir itself: ${target}`);
  if (!path.startsWith(prefix)) throw new Error(`refusing path outside work_dir: ${target}`);
}

async function rmInside(workDir: string, target: string): Promise<void> {
  assertInsideWorkDir(workDir, target);
  await rm(resolve(target), { recursive: true, force: true });
}

async function dirSize(path: string): Promise<number> {
  if (!existsSync(path)) return 0;
  const info = await stat(path);
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) return 0;
  let total = 0;
  const entries = await readdir(path, { withFileTypes: true });
  for (const e of entries) {
    const p = join(path, e.name);
    if (e.isDirectory()) total += await dirSize(p);
    else if (e.isFile() || e.isSymbolicLink()) {
      try {
        total += (await stat(p)).size;
      } catch {
        /* ignore */
      }
    }
  }
  return total;
}

async function findMirrors(mirrorsRoot: string): Promise<string[]> {
  const out: string[] = [];
  if (!existsSync(mirrorsRoot)) return out;
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = join(dir, e.name);
      if (e.name.endsWith(".git")) out.push(p);
      else await walk(p);
    }
  }
  await walk(mirrorsRoot);
  return out;
}

function abandonMs(cfg: GlobalConfig): number {
  return (cfg.retention.abandon_hours ?? 24) * 3600 * 1000;
}

function isPosted(job: Job): boolean {
  return job.publication_state === "posted" || job.publication_state === "stale";
}

/** Serialize scratch delete vs prepare of the same job id (mention requeue can race the hourly janitor). */
const scratchGates = new Map<string, Promise<void>>();

export async function withScratchGate<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
  const prev = scratchGates.get(jobId) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>(r => { release = r; });
  const next = prev.then(() => held);
  scratchGates.set(jobId, next);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (scratchGates.get(jobId) === next) scratchGates.delete(jobId);
  }
}

/** Prepare waits here so a late janitor delete cannot remove the new attempt's tree. In-process only: the CLI `janitor` command shares no Map with a daemon worker and relies on liveFinalJob. */
export function waitScratchGate(jobId: string): Promise<void> {
  return scratchGates.get(jobId) ?? Promise.resolve();
}

function liveFinalJob(queue: QueueStore | undefined, id: string, fallback: Job | undefined, inflight?: ReadonlySet<string>): Job | null {
  if (inflight?.has(id)) return null;
  const live = queue ? queue.get(id) : fallback;
  if (!live || !FINAL[live.state]) return null;
  if (inflight?.has(live.id)) return null;
  return live;
}

/** Compact job summary persisted before scratch cleanup. */
export interface JobSummaryRecord {
  job_id: string;
  repo: string;
  pr: number | null;
  head_sha: string;
  base_sha: string | null;
  state: JobState;
  updated_at: string;
  findings: Array<{ priority: string; category: string; file: string; line: number | null; title: string }>;
}

export function buildJobSummary(
  job: Job,
  result?: { review?: { findings?: Array<{ priority: string; category: string; file: string; line: number | null; title: string }> } } | null,
): JobSummaryRecord {
  return {
    job_id: job.id,
    repo: job.repo,
    pr: job.pr,
    head_sha: job.head_sha,
    base_sha: job.base_sha,
    state: job.state,
    updated_at: job.updated_at,
    findings: (result?.review?.findings ?? []).map(f => ({
      priority: f.priority,
      category: f.category,
      file: f.file,
      line: f.line,
      title: f.title,
    })),
  };
}

export async function readEvalSummary(workDir: string, jobId: string): Promise<JobSummaryRecord | null> {
  const p = evalSummaryPath({ work_dir: workDir }, jobId);
  const f = Bun.file(p);
  if (!(await f.exists())) return null;
  return (await f.json()) as JobSummaryRecord;
}

/** Write the compact summary, then delete checkout + scratch. Caller must have already stored kept records. */
export async function cleanupJobScratch(cfg: Pick<GlobalConfig, "work_dir">, job: Job, queue?: QueueStore, inflight?: ReadonlySet<string>): Promise<void> {
  const run = async () => {
    const live = liveFinalJob(queue, job.id, job, inflight);
    if (!live) return;
    const result = queue?.resultFor(live.id);
    const summaryPath = evalSummaryPath(cfg, live.id);
    assertInsideWorkDir(cfg.work_dir, summaryPath);
    await mkdir(dirname(summaryPath), { recursive: true });
    await Bun.write(summaryPath, `${JSON.stringify(buildJobSummary(live, result))}\n`);
    await removeJobScratch(cfg, live, queue, inflight);
  };
  return queue ? withScratchGate(job.id, run) : run();
}

export async function removeJobScratch(cfg: Pick<GlobalConfig, "work_dir">, job: Pick<Job, "id" | "repo">, queue?: QueueStore, inflight?: ReadonlySet<string>): Promise<void> {
  const stillFinal = () => liveFinalJob(queue, job.id, queue ? undefined : (job as Job), inflight);
  if (queue && !stillFinal()) return;
  const workDir = cfg.work_dir;
  const rd = runDir(cfg, job.id);
  const gitDir = mirrorDir(cfg, job.repo);
  if (existsSync(rd)) {
    const entries = await readdir(rd, { withFileTypes: true });
    for (const e of entries) {
      if (keepRunEntry(e.name)) continue;
      if (queue && !stillFinal()) return;
      const p = join(rd, e.name);
      if (e.isDirectory() && existsSync(gitDir)) {
        await removeDetachedWorktree(gitDir, p).catch(() => {});
      }
      await rmInside(workDir, p);
    }
  }
  if (queue && !stillFinal()) return;
  const checkout = join(workDir, "checkouts", job.id);
  if (existsSync(checkout)) await rmInside(workDir, checkout);
  const sessions = sessionDir(cfg, job.id);
  if (existsSync(sessions)) await rmInside(workDir, sessions);
}


export async function runJanitor(cfg: GlobalConfig, opts: JanitorOpts): Promise<JanitorReport> {
  const workDir = resolve(cfg.work_dir);
  const now = (opts.now ?? new Date()).getTime();
  const inflight = new Set(opts.inflightJobIds ?? []);
  const staleAfter = abandonMs(cfg);
  const report: JanitorReport = {
    removedTrees: [],
    prunedRuns: [],
    gcMirrors: [],
    workBytes: 0,
    workSizeCapBytes: cfg.retention.work_size_cap_gb * 1024 * 1024 * 1024,
    overCap: false,
    unconfiguredMirrors: [],
    deletedMirrors: [],
    abandoned: [],
    cleanedScratch: [],
  };

  for (const snap of [...opts.queue.listByState("preparing"), ...opts.queue.listByState("reviewing")]) {
    if (inflight.has(snap.id)) continue;
    const job = opts.queue.get(snap.id);
    if (!job || (job.state !== "preparing" && job.state !== "reviewing")) continue;
    if (inflight.has(job.id)) continue;
    const idle = now - Date.parse(job.updated_at);
    if (!Number.isFinite(idle) || idle < staleAfter) continue;
    const failed = opts.queue.transition(job.id, "failed", "abandoned");
    await cleanupJobScratch(cfg, failed, opts.queue, inflight);
    report.abandoned.push(job.id);
    report.cleanedScratch.push(job.id);
    if (!existsSync(join(runDir(cfg, job.id), "tree"))) report.removedTrees.push(job.id);
  }

  const jobs = new Map(opts.queue.allJobs().map(j => [j.id, j]));
  const active = new Set<string>();
  for (const id of inflight) active.add(id);
  for (const job of jobs.values()) {
    if (job.state !== "preparing" && job.state !== "reviewing") continue;
    if (inflight.has(job.id) || now - Date.parse(job.updated_at) < staleAfter) active.add(job.id);
  }

  const runsRoot = join(workDir, "runs");
  const cutoff = now - cfg.retention.run_days * 86400 * 1000;
  if (existsSync(runsRoot)) {
    const dirs = await readdir(runsRoot, { withFileTypes: true });
    for (const j of dirs) {
      if (!j.isDirectory()) continue;
      const jobPath = join(runsRoot, j.name);
      assertInsideWorkDir(workDir, jobPath);
      if (inflight.has(j.name) || active.has(j.name)) continue;
      const live = opts.queue.get(j.name);
      const st = await stat(jobPath);
      if (live && FINAL[live.state]) {
        const tree = join(jobPath, "tree");
        const hadTree = existsSync(tree);
        await cleanupJobScratch(cfg, live, opts.queue, inflight);
        report.cleanedScratch.push(j.name);
        if (hadTree && !existsSync(tree)) report.removedTrees.push(j.name);
      }
      const again = opts.queue.get(j.name);
      const stamp = again ? Date.parse(again.updated_at) : NaN;
      const dropEntire = again
        ? isPosted(again) && FINAL[again.state] && !inflight.has(again.id) && (Number.isFinite(stamp) ? stamp : st.mtimeMs) < cutoff
        : st.mtimeMs < cutoff;
      if (dropEntire) {
        await rmInside(workDir, jobPath);
        report.prunedRuns.push(j.name);
      }
    }
  }

  const checkoutsRoot = join(workDir, "checkouts");
  if (existsSync(checkoutsRoot)) {
    const dirs = await readdir(checkoutsRoot, { withFileTypes: true });
    for (const j of dirs) {
      if (!j.isDirectory()) continue;
      if (inflight.has(j.name) || active.has(j.name)) continue;
      const p = join(checkoutsRoot, j.name);
      const live = opts.queue.get(j.name);
      if (live && !FINAL[live.state]) continue;
      if (!live) {
        const st = await stat(p);
        if (st.mtimeMs >= cutoff) continue;
      }
      await rmInside(workDir, p);
    }
  }


  const mirrorsRoot = join(workDir, "mirrors");
  const found = await findMirrors(mirrorsRoot);
  const configured: Record<string, true> = {};
  for (const name of opts.repos.keys()) configured[resolve(mirrorDir(cfg, name))] = true;
  const activeRepos = new Set<string>();
  for (const job of jobs.values()) {
    if (active.has(job.id) || job.state === "queued" || job.state === "preparing" || job.state === "reviewing") {
      activeRepos.add(job.repo);
    }
  }

  for (const m of found) {
    const resolved = resolve(m);
    if (existsSync(resolved)) {
      await pruneAndGcMirror(resolved);
      report.gcMirrors.push(resolved);
    }
    if (configured[resolved] === true) continue;
    report.unconfiguredMirrors.push(resolved);
    const repo = relative(resolve(mirrorsRoot), resolved).replace(/\.git$/, "").split(sep).join("/");
    if (activeRepos.has(repo)) continue;
    assertInsideWorkDir(workDir, resolved);
    await deleteMirror(resolved);
    report.deletedMirrors.push(resolved);
  }

  report.workBytes = await dirSize(workDir);
  report.overCap = report.workBytes > report.workSizeCapBytes;
  return report;
}
