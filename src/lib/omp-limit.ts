import { AsyncLocalStorage } from "node:async_hooks";
import { loadGlobalConfig } from "./config.ts";
import { spawnGroup, type GroupRun } from "./omp-spawn.ts";

const processPriority = new AsyncLocalStorage<number>();

/** Finder remaining-pass count (lower = sooner). Other stages keep the default 0. */
export function withProcessPriority<T>(priority: number, fn: () => T): T {
  return processPriority.run(priority, fn);
}

type Waiter = { grant: () => void; priority: number; seq: number };

/** Permits shared by every OMP stage and job. Same priority stays FIFO; lower priority number is served first. */
export class ProcessLimiter {
  private active = 0;
  private seq = 0;
  private readonly waiting: Waiter[] = [];

  constructor(private limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("process limit must be a positive integer");
  }

  /** Change the cap; a raise grants waiting callers at once, a cut takes effect as permits are released. */
  setLimit(limit: number): void {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("process limit must be a positive integer");
    this.limit = limit;
    while (this.active < this.limit && this.waiting.length > 0) this.waiting.shift()!.grant();
  }

  acquire(signal?: AbortSignal, priority?: number): Promise<(() => void) | null> {
    if (signal?.aborted) return Promise.resolve(null);
    const prio = priority ?? processPriority.getStore() ?? 0;
    const { promise, resolve } = Promise.withResolvers<(() => void) | null>();
    const abort = () => {
      const index = this.waiting.findIndex(w => w.grant === grant);
      if (index < 0) return;
      this.waiting.splice(index, 1);
      resolve(null);
    };
    const grant = () => {
      signal?.removeEventListener("abort", abort);
      this.active++;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        this.active--;
        if (this.active < this.limit) this.waiting.shift()?.grant();
      });
    };
    if (this.active < this.limit) grant();
    else {
      const waiter: Waiter = { grant, priority: prio, seq: this.seq++ };
      let i = 0;
      while (
        i < this.waiting.length &&
        (this.waiting[i]!.priority < waiter.priority ||
          (this.waiting[i]!.priority === waiter.priority && this.waiting[i]!.seq < waiter.seq))
      ) i++;
      this.waiting.splice(i, 0, waiter);
      signal?.addEventListener("abort", abort, { once: true });
    }
    return promise;
  }
}

let daemonLimiter: Promise<ProcessLimiter> | undefined;
const providerLimiters = new Map<string, ProcessLimiter>();

/** Daemon-wide per-provider cap, shared across jobs. The latest configured limit applies. */
export function sharedProviderLimiter(provider: string, limit: number): ProcessLimiter {
  const existing = providerLimiters.get(provider);
  if (existing) {
    existing.setLimit(limit);
    return existing;
  }
  const created = new ProcessLimiter(limit);
  providerLimiters.set(provider, created);
  return created;
}

const ALLOWED_ENV_EXACT: Record<string, true> = {
  PATH: true,
  HOME: true,
  USER: true,
  TMPDIR: true,
  LANG: true,
  TERM: true,
  ANTHROPIC_API_KEY: true,
  OPENAI_API_KEY: true,
  XAI_API_KEY: true,
  OPENROUTER_API_KEY: true,
  DEEPINFRA_API_KEY: true,
  REFUSELESS_API_KEY: true,
};

const ALLOWED_ENV_PREFIXES = [
  "LC_",
  "XDG_",
  "NODE_",
  "BUN_",
  "CLAUDE_",
  "CODEX_",
  "OMP_",
  "AGY_",
  "FAKE_",
] as const;

/** Build a sanitized child environment without leaking host/server secrets from `process.env`. */
export function sanitizeChildEnv(
  baseEnv: Record<string, string | undefined>,
  overrides?: Record<string, string | undefined>,
  extra?: Record<string, string>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined && (ALLOWED_ENV_EXACT[k] === true || ALLOWED_ENV_PREFIXES.some(p => k.startsWith(p)))) {
      out[k] = v;
    }
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) out[k] = v;
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
  }
  return out;
}

/** Waiting for a permit happens before spawnGroup starts its process timeout. */
export async function spawnOmp(
  args: string[],
  opts: Omit<Parameters<typeof spawnGroup>[1], "inheritEnv">,
): Promise<GroupRun> {
  const cfg = await loadGlobalConfig();
  daemonLimiter ??= Promise.resolve(new ProcessLimiter(cfg.omp_process_limit));
  const release = await (await daemonLimiter).acquire(opts.signal);
  if (!release) return { stdout: "", stderr: "", code: -1, timedOut: false, memoryKilled: false };
  try {
    const env = sanitizeChildEnv(process.env, opts.env, {
      // Disable the agent's automatic QA tool injection, which otherwise adds a tool even to an explicitly empty --tools list.
      PI_AUTO_QA: "0",
      OPEN_REVIEW_BOT_MAX_OUTPUT_TOKENS: String(cfg.stages?.finders.max_output_tokens ?? 49152),
      FLUX_REVIEW_OPENROUTER_MAX_OUTPUT_TOKENS: String(cfg.stages?.finders.max_output_tokens ?? 49152),
    });
    return await spawnGroup(args, { ...opts, env, inheritEnv: false });
  } finally {
    release();
  }
}
