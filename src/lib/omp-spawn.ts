import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { loadGlobalConfig } from "./config.ts";

/** SIGTERM to SIGKILL grace for a stopped process group. */
const KILL_GRACE_MS = 10_000;
/** After SIGKILL, how long to keep waiting on pipes a grandchild that escaped the group may still hold. */
const PIPE_GRACE_MS = 2_000;
/** Memory-scoped children share this total cap in addition to their per-scope caps. */
export const TOOL_SLICE = "orb-tools.slice";
const DEFAULT_TOOL_MEMORY_MAX_MB = 5120;
let configuredToolMemory: Promise<number> | undefined;
let cappedSlice: string | undefined;

const liveGroups = new Set<number>();
const liveScopes = new Set<string>();
let scopeSeq = 0;
let scopeDetect: { ok: true } | { ok: false; reason: string } | undefined;
let warnedUncapped = false;

function signalGroup(pgid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pgid, signal);
  } catch {
    // The group has already exited.
  }
}

function scopeCgroupPath(unit: string): string {
  const uid = process.getuid?.() ?? 0;
  // systemd nests orb-tools.slice under orb.slice.
  return `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/orb.slice/${TOOL_SLICE}/${unit}`;
}

function killCgroup(unit: string) {
  try {
    writeFileSync(`${scopeCgroupPath(unit)}/cgroup.kill`, "1");
  } catch {
    // Scope already gone.
  }
}

function killScope(unit: string, signal: NodeJS.Signals) {
  try {
    Bun.spawn(["systemctl", "--user", "kill", "--kill-whom=all", "-s", signal, unit], {
      stdout: "ignore",
      stderr: "ignore",
    });
  } catch {
    // Unit already gone.
  }
  if (signal === "SIGKILL") killCgroup(unit);
}

function killLiveGroups() {
  for (const pgid of liveGroups) signalGroup(pgid, "SIGKILL");
  liveGroups.clear();
  for (const unit of liveScopes) killCgroup(unit);
  liveScopes.clear();
}

process.on("exit", killLiveGroups);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  const terminate = () => {
    killLiveGroups();
    process.removeListener(signal, terminate);
    // Re-deliver rather than exit(0), retaining the signal's termination status.
    process.kill(process.pid, signal);
  };
  process.on(signal, terminate);
}

/** Cached hardware checks only; bus reachability depends on the child's env. */
function detectMemoryHardware(): { ok: true } | { ok: false; reason: string } {
  if (scopeDetect) return scopeDetect;
  if (!Bun.which("systemd-run")) {
    scopeDetect = { ok: false, reason: "systemd-run not found" };
    return scopeDetect;
  }
  if (!existsSync("/sys/fs/cgroup/cgroup.controllers")) {
    scopeDetect = { ok: false, reason: "cgroup v2 not mounted" };
    return scopeDetect;
  }
  const uid = process.getuid?.();
  if (uid == null) {
    scopeDetect = { ok: false, reason: "no uid" };
    return scopeDetect;
  }
  const delegated = `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/cgroup.controllers`;
  try {
    const controllers = readFileSync(delegated, "utf8");
    if (!` ${controllers.trim()} `.includes(" memory ")) {
      scopeDetect = { ok: false, reason: `memory controller not delegated to user@${uid}.service` };
      return scopeDetect;
    }
  } catch {
    scopeDetect = { ok: false, reason: `memory controller not delegated to user@${uid}.service` };
    return scopeDetect;
  }
  scopeDetect = { ok: true };
  return scopeDetect;
}

/** systemd-run --user needs the child's bus env; do not assume `/run/user` when XDG_RUNTIME_DIR is unset. */
function detectMemoryScope(env: Record<string, string | undefined>, memoryMaxMB = DEFAULT_TOOL_MEMORY_MAX_MB): { ok: true } | { ok: false; reason: string } {
  const hardware = detectMemoryHardware();
  if (!hardware.ok) return hardware;
  const runtimeDir = env.XDG_RUNTIME_DIR;
  if (runtimeDir) {
    if (!existsSync(`${runtimeDir}/bus`) && !existsSync(`${runtimeDir}/systemd/private`)) return { ok: false, reason: `no systemd user manager at ${runtimeDir}` };
  } else if (!env.DBUS_SESSION_BUS_ADDRESS) {
    return { ok: false, reason: "no XDG_RUNTIME_DIR or DBUS_SESSION_BUS_ADDRESS in child environment" };
  }
  const key = `${runtimeDir ?? ""}:${env.DBUS_SESSION_BUS_ADDRESS ?? ""}:${memoryMaxMB}`;
  if (cappedSlice !== key) {
    const slice = Bun.spawnSync(
      ["systemctl", "--user", "set-property", "--runtime", TOOL_SLICE, `MemoryMax=${memoryMaxMB}M`, "MemorySwapMax=0"],
      { env, stdout: "ignore", stderr: "pipe" },
    );
    if (slice.exitCode !== 0) return { ok: false, reason: `cannot cap ${TOOL_SLICE}: ${slice.stderr.toString().trim()}` };
    cappedSlice = key;
  }
  return { ok: true };
}

export function memoryScopeAvailable(): boolean {
  return detectMemoryScope(process.env).ok;
}

function warnUncapped(reason: string) {
  if (warnedUncapped) return;
  warnedUncapped = true;
  process.stderr.write(`spawnGroup: systemd memory scope unavailable (${reason}); running uncapped\n`);
}

/** `stalled`: killed because stdout went silent for `idleTimeoutSec` (also sets `timedOut`). */
export type GroupRun = { stdout: string; stderr: string; code: number; timedOut: boolean; memoryKilled: boolean; stalled?: boolean };

/**
 * Run `args` in its own process group under a hard wall clock (omp's `--max-time` alone has hung 29+ min).
 * Past `timeoutSec` the whole group gets SIGTERM, then SIGKILL after a 10 s grace; the pipes are abandoned 2 s
 * after that, returning code -1 and empty output. A run that finished before the deadline returns as is.
 * `memoryMaxMB` wraps the child in a systemd user scope (`MemoryMax` + `MemorySwapMax=0`) when the child's
 * effective environment can reach a user manager with a memory controller; otherwise the child runs uncapped
 * (one stderr note per process). `env` overlays `process.env` unless `inheritEnv` is false.
 */
export async function spawnGroup(
  args: string[],
  opts: {
    cwd: string;
    env?: Record<string, string | undefined>;
    inheritEnv?: boolean;
    stdin?: string;
    timeoutSec: number;
    /** Kill the group when stdout stays silent this long. OMP JSON mode streams thinking and text deltas, so silence means the call stalled, not that the model is still working. */
    idleTimeoutSec?: number;
    signal?: AbortSignal;
    memoryMaxMB?: number;
    /** New stdout chunk. Return `"abort"` to kill the group (finder cap fail-fast). */
    onStdout?: (chunk: string) => "abort" | void;
  },
): Promise<GroupRun> {
  if (opts.signal?.aborted) return { stdout: "", stderr: "", code: -1, timedOut: false, memoryKilled: false };
  let argv = args;
  let unit: string | undefined;
  const env = opts.inheritEnv === false
    ? Object.fromEntries(Object.entries(opts.env ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined))
    : (opts.env ? { ...process.env, ...opts.env } : undefined);
  if (opts.memoryMaxMB != null && opts.memoryMaxMB > 0) {
    configuredToolMemory ??= loadGlobalConfig().then(cfg => cfg.tool_memory_max_mb ?? DEFAULT_TOOL_MEMORY_MAX_MB);
    const detect = detectMemoryScope(env ?? process.env, await configuredToolMemory);
    if (detect.ok) {
      unit = `flux-spawn-${process.pid}-${++scopeSeq}.scope`;
      argv = [
        "systemd-run",
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        `--unit=${unit}`,
        `--slice=${TOOL_SLICE}`,
        "-p",
        `MemoryMax=${Math.floor(opts.memoryMaxMB)}M`,
        "-p",
        "MemorySwapMax=0",
        "--",
        ...args,
      ];
    } else {
      warnUncapped(detect.reason);
    }
  }
  const proc = Bun.spawn(argv, {
    cwd: opts.cwd,
    env,
    ...(opts.stdin !== undefined ? { stdin: new TextEncoder().encode(opts.stdin) } : {}),
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  liveGroups.add(proc.pid);
  if (unit) liveScopes.add(unit);
  let timedOut = false;
  let stalled = false;
  let stopping = false;
  let settled = false;
  let pipeTimer: Timer | undefined;
  let resolveAbandon!: (value: null) => void;
  const abandon = new Promise<null>(resolve => { resolveAbandon = resolve; });
  const stop = () => {
    if (stopping) return;
    stopping = true;
    signalGroup(proc.pid, "SIGTERM");
    if (unit) killScope(unit, "SIGTERM");
    // Keep this timer even if the leader and its pipes close: descendants may
    // ignore SIGTERM and no longer hold a pipe.
    setTimeout(() => {
      signalGroup(proc.pid, "SIGKILL");
      if (unit) {
        killScope(unit, "SIGKILL");
        liveScopes.delete(unit);
      }
      liveGroups.delete(proc.pid);
      if (!settled) pipeTimer = setTimeout(() => resolveAbandon(null), PIPE_GRACE_MS);
    }, KILL_GRACE_MS);
  };
  const timeout = setTimeout(() => {
    if (stopping) return;
    timedOut = true;
    stop();
  }, opts.timeoutSec * 1000);
  let idleTimer: Timer | undefined;
  const armIdle = () => {
    if (opts.idleTimeoutSec == null || stopping) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (stopping) return;
      timedOut = true;
      stalled = true;
      stop();
    }, opts.idleTimeoutSec * 1000);
  };
  armIdle();
  opts.signal?.addEventListener("abort", stop, { once: true });
  // Covers an abort occurring during spawn, before the listener was installed.
  if (opts.signal?.aborted) stop();
  try {
    const stdoutP = opts.onStdout || opts.idleTimeoutSec != null
      ? (async () => {
          const reader = proc.stdout.getReader();
          const decoder = new TextDecoder();
          let acc = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = decoder.decode(value, { stream: true });
            acc += chunk;
            armIdle();
            if (opts.onStdout?.(chunk) === "abort") stop();
          }
          acc += decoder.decode();
          return acc;
        })()
      : new Response(proc.stdout).text();
    const done = await Promise.race([
      Promise.all([stdoutP, new Response(proc.stderr).text(), proc.exited]),
      abandon,
    ]);
    const [stdout, stderr, code] = done ?? ["", "", -1];
    const memoryKilled = !timedOut && !stopping && code === 137;
    return { stdout, stderr, code, timedOut, memoryKilled, ...(stalled ? { stalled } : {}) };
  } finally {
    settled = true;
    clearTimeout(timeout);
    clearTimeout(idleTimer);
    opts.signal?.removeEventListener("abort", stop);
    clearTimeout(pipeTimer);
    if (!stopping) {
      liveGroups.delete(proc.pid);
      if (unit) liveScopes.delete(unit);
    }
  }
}
