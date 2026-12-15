import { existsSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Candidate } from "../lib/types.ts";
import { spawnGroup } from "../lib/omp-spawn.ts";
import { parseAddedLines } from "../prepare/diff.ts";
import { firstLines, normalizeRepoPath } from "./candidate.ts";
import {
  changedHeadFiles,
  deadcodeCandidates,
  diffDeadcode,
  locateDeadcodeFile,
  parseDeadcodeJson,
  parseDeadcodeText,
  type DeadcodeHit,
} from "./deadcode.ts";
import { candidatesFromOpenGrep } from "./opengrep.ts";
import { ProcessLimiter } from "../lib/omp-limit.ts";

export type RunStaticOpts = {
  root: string;
  ruleDir: string;
  headDir: string;
  baseDir: string | null;
  deadcodeModules: string[];
  diffPatch: string;
  toolsBin: string;
  /** Enables the base-side deadcode cache when it matches `git -C baseDir rev-parse HEAD`. */
  baseSha?: string | null;
  /** Defaults to <root>/.cache/open-review-bot/static. */
  cacheDir?: string;
  /** Wall-clock timeout in seconds for opengrep and deadcode; defaults to STATIC_CMD_TIMEOUT_S. */
  timeoutSec?: number;
  /** Abort kills running opengrep/deadcode children the same way a timeout does. */
  signal?: AbortSignal;
};

const deadcodeLimiter = new ProcessLimiter(1);
export const STATIC_CMD_TIMEOUT_S = 300;
const STATIC_MEMORY_MAX_MB = 2048;
const DEADCODE_ENV = { GOMEMLIMIT: "1536MiB", GOMAXPROCS: "2", GOFLAGS: "-p=2" };

export type RunStaticResult = {
  candidates: Candidate[];
  timings: Record<string, number>;
  errors: string[];
};

type CmdResult = { stdout: string; stderr: string; code: number; timedOut: boolean; aborted: boolean; memoryKilled: boolean };

async function runCmd(
  argv: string[],
  cwd: string,
  timeoutSec: number,
  signal?: AbortSignal,
  extra?: { memoryMaxMB?: number; env?: Record<string, string> },
): Promise<CmdResult> {
  const r = await spawnGroup(argv, { cwd, timeoutSec, signal, ...extra });
  return {
    stdout: r.stdout,
    stderr: r.stderr,
    code: r.code,
    timedOut: r.timedOut,
    aborted: Boolean(signal?.aborted) && !r.timedOut,
    memoryKilled: r.memoryKilled,
  };
}

function cmdHalt(result: CmdResult, timeoutSec: number): string | undefined {
  if (result.timedOut) return `timed out after ${timeoutSec}s`;
  if (result.memoryKilled) return "killed for memory";
  if (result.aborted) return "aborted";
  return undefined;
}

function trimErr(s: string): string {
  const t = s.trim().replace(/\s+/g, " ");
  return t.length <= 300 ? t : t.slice(0, 300);
}

/** HEAD of `dir`, or null when it is not a git tree. */
async function revParseHead(dir: string): Promise<string | null> {
  try {
    const proc = Bun.spawn(["git", "-C", dir, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "ignore" });
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code !== 0) return null;
    const sha = stdout.trim();
    return sha.length > 0 ? sha : null;
  } catch {
    return null;
  }
}

export async function runStatic(opts: RunStaticOpts): Promise<RunStaticResult> {
  const resolved: RunStaticOpts = {
    ...opts,
    ruleDir: isAbsolute(opts.ruleDir) ? opts.ruleDir : join(opts.root, opts.ruleDir),
    headDir: isAbsolute(opts.headDir) ? opts.headDir : join(opts.root, opts.headDir),
    baseDir: opts.baseDir == null ? null : isAbsolute(opts.baseDir) ? opts.baseDir : join(opts.root, opts.baseDir),
    toolsBin: isAbsolute(opts.toolsBin) ? opts.toolsBin : join(opts.root, opts.toolsBin),
  };
  const added = parseAddedLines(resolved.diffPatch);
  const errors: string[] = [];
  const timings: Record<string, number> = {};
  const [og, dc] = await Promise.all([
    runOpenGrep(resolved, added, errors, timings),
    runDeadcode(resolved, errors, timings),
  ]);
  return { candidates: [...og, ...dc], timings, errors };
}

async function runOpenGrep(
  opts: RunStaticOpts,
  added: Record<string, Set<number>>,
  errors: string[],
  timings: Record<string, number>,
): Promise<Candidate[]> {
  const bin = join(opts.toolsBin, "opengrep");
  const t0 = performance.now();
  try {
    if (!(await Bun.file(bin).exists())) {
      errors.push(`opengrep: not found at ${bin}`);
      return [];
    }
    const timeoutSec = opts.timeoutSec ?? STATIC_CMD_TIMEOUT_S;
    const result = await runCmd(
      [bin, "scan", "--config", opts.ruleDir, "--json", "--quiet", "--disable-version-check", "."],
      opts.headDir,
      timeoutSec,
      opts.signal,
      { memoryMaxMB: STATIC_MEMORY_MAX_MB },
    );
    const halt = cmdHalt(result, timeoutSec);
    if (halt) {
      errors.push(`opengrep: ${halt}`);
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      errors.push(`opengrep: invalid JSON (exit ${result.code}): ${trimErr(result.stderr || result.stdout)}`);
      return [];
    }
    if (result.code >= 2) errors.push(`opengrep: exit ${result.code}: ${trimErr(result.stderr)}`);
    return candidatesFromOpenGrep(parsed, added, { root: opts.headDir });
  } catch (e) {
    errors.push(`opengrep: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  } finally {
    timings.opengrep = Math.round(performance.now() - t0);
  }
}

async function runDeadcode(
  opts: RunStaticOpts,
  errors: string[],
  timings: Record<string, number>,
): Promise<Candidate[]> {
  const t0 = performance.now();
  try {
    if (opts.baseDir == null || opts.deadcodeModules.length === 0) return [];
    const bin = join(opts.toolsBin, "deadcode");
    if (!(await Bun.file(bin).exists())) {
      errors.push(`deadcode: not found at ${bin}`);
      return [];
    }
    const changed = changedHeadFiles(opts.diffPatch);
    const modules = modulesTouched(opts.deadcodeModules, changed);
    if (modules.length === 0) return [];
    const version = Bun.hash(await Bun.file(bin).arrayBuffer()).toString(16);
    const cacheDir = opts.cacheDir ?? join(opts.root, ".cache/open-review-bot/static");
    const treeSha = await revParseHead(opts.baseDir);
    const baseCache =
      opts.baseSha && treeSha && treeSha === opts.baseSha
        ? { dir: cacheDir, baseSha: treeSha, version }
        : null;
    const timeoutSec = opts.timeoutSec ?? STATIC_CMD_TIMEOUT_S;
    // deadcodeCached waits on the shared limiter, so these run one at a time across all reviews.
    const jobs = modules.flatMap(mod => [
      { tree: opts.headDir, mod, side: "head" as const, cache: null },
      { tree: opts.baseDir!, mod, side: "base" as const, cache: baseCache },
    ]);
    const hits = await Promise.all(jobs.map(job =>
      deadcodeCached(bin, job.tree, job.mod, errors, job.side, job.cache, timeoutSec, opts.signal),
    ));
    // A failed base run leaves nothing to subtract, so every head hit would look new: drop the module.
    const baseHits: DeadcodeHit[] = [];
    const headHits: DeadcodeHit[] = [];
    for (let i = 0; i < jobs.length; i += 2) {
      const [head, base] = [hits[i], hits[i + 1]];
      if (base == null) {
        errors.push(`deadcode ${jobs[i]!.mod}: base run failed; candidates suppressed (static incomplete)`);
        continue;
      }
      baseHits.push(...base);
      headHits.push(...(head ?? []));
    }
    const newly = diffDeadcode(baseHits, headHits, changed);
    const withEvidence: DeadcodeHit[] = [];
    for (const h of newly) {
      withEvidence.push({ ...h, evidence: await readEvidence(opts.headDir, h.file, h.line) });
    }
    return deadcodeCandidates(withEvidence);
  } catch (e) {
    errors.push(`deadcode: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  } finally {
    timings.deadcode = Math.round(performance.now() - t0);
  }
}

/** Configured modules that contain at least one changed head file; deadcode hits outside changed files are dropped anyway. */
export function modulesTouched(modules: string[], changed: Set<string>): string[] {
  return modules.filter(mod => {
    if (mod === ".") return changed.size > 0;
    const prefix = `${normalizeRepoPath(mod).replace(/\/+$/, "")}/`;
    for (const f of changed) if (f.startsWith(prefix)) return true;
    return false;
  });
}

type BaseCache = { dir: string; baseSha: string; version: string };

async function deadcodeCached(
  bin: string,
  tree: string,
  mod: string,
  errors: string[],
  side: "base" | "head",
  cache: BaseCache | null,
  timeoutSec: number,
  signal?: AbortSignal,
): Promise<DeadcodeHit[] | null> {
  // The timeout starts only after the permit, inside spawnGroup. Checking the cache under the permit lets a
  // review queued behind another on the same base reuse that run instead of repeating it.
  const release = await deadcodeLimiter.acquire(signal);
  if (!release) {
    errors.push(`deadcode ${side} ${mod}: aborted`);
    return null;
  }
  try {
    const cacheFile = cache ? join(cache.dir, `deadcode-${cache.baseSha}-${mod.replaceAll("/", "_")}-${cache.version}.json`) : null;
    if (cacheFile) {
      const f = Bun.file(cacheFile);
      if (await f.exists()) {
        try {
          return (await f.json()) as DeadcodeHit[];
        } catch {
          // corrupt cache entry: recompute below
        }
      }
    }
    const hits = await deadcodeModule(bin, tree, mod, errors, side, timeoutSec, signal);
    if (hits && cache && cacheFile) {
      await mkdir(cache.dir, { recursive: true });
      const tmp = `${cacheFile}.${process.pid}.tmp`;
      await Bun.write(tmp, JSON.stringify(hits));
      await rename(tmp, cacheFile);
    }
    return hits;
  } finally {
    release();
  }
}

/** Hits for one module, or null when the run failed (failures are never cached). */
async function deadcodeModule(
  bin: string,
  tree: string,
  mod: string,
  errors: string[],
  side: "base" | "head",
  timeoutSec: number,
  signal?: AbortSignal,
): Promise<DeadcodeHit[] | null> {
  const modDir = join(tree, mod);
  if (!existsSync(modDir)) {
    errors.push(`deadcode ${side} ${mod}: module dir missing`);
    return null;
  }
  const result = await runCmd([bin, "-json", "./..."], modDir, timeoutSec, signal, {
    memoryMaxMB: STATIC_MEMORY_MAX_MB,
    env: DEADCODE_ENV,
  });
  const halt = cmdHalt(result, timeoutSec);
  if (halt) {
    errors.push(`deadcode ${side} ${mod}: ${halt}`);
    return null;
  }
  if (result.code !== 0) {
    const textHits = parseDeadcodeText(result.stdout);
    if (textHits.length > 0) return relocate(textHits, mod, tree);
    errors.push(`deadcode ${side} ${mod}: exit ${result.code}: ${trimErr(result.stderr || result.stdout)}`);
    return null;
  }
  try {
    return relocate(parseDeadcodeJson(JSON.parse(result.stdout || "[]")), mod, tree);
  } catch {
    return relocate(parseDeadcodeText(result.stdout), mod, tree);
  }
}

function relocate(hits: DeadcodeHit[], moduleDir: string, root: string): DeadcodeHit[] {
  return hits.map(h => ({ ...h, file: locateDeadcodeFile(h.file, moduleDir, root) }));
}

async function readEvidence(root: string, file: string, line: number): Promise<string> {
  try {
    const text = await Bun.file(join(root, normalizeRepoPath(file, root))).text();
    return firstLines(text.split("\n").slice(Math.max(0, line - 1)).join("\n"), 3);
  } catch {
    return "";
  }
}
