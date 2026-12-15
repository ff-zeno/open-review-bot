import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadGlobalConfig } from "./config.ts";
import { memoryScopeAvailable, spawnGroup, TOOL_SLICE } from "./omp-spawn.ts";

const dirs: string[] = [];
// These integration tests exercise real OS signals and the production grace
// deadline; fake timers cannot advance the separately spawned processes.
const pids: number[] = [];
afterEach(async () => {
  for (const pid of pids.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch {} }
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
async function temp() {
  const dir = await mkdtemp(join(tmpdir(), "spawn-group-"));
  dirs.push(dir);
  return dir;
}
async function until(check: () => Promise<boolean>, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(25);
  }
  throw new Error("Process condition did not become true");
}
async function stopped(pid: number) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch { return true; }
}
const stubborn = `process.on('SIGTERM', () => {}); await Bun.write(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);`;

test("collects a successful command's output and exit code", async () => {
  const result = await spawnGroup([process.execPath, "-e", "console.log('out'); console.error('err'); process.exit(7)"], { cwd: process.cwd(), timeoutSec: 5 });
  expect(result).toEqual({ stdout: "out\n", stderr: "err\n", code: 7, timedOut: false, memoryKilled: false });
});

test("an already aborted signal never starts the command", async () => {
  const dir = await temp();
  const signal = AbortSignal.abort();
  const result = await spawnGroup(["/does/not/exist"], { cwd: dir, timeoutSec: 1, signal });
  expect(result).toEqual({ stdout: "", stderr: "", code: -1, timedOut: false, memoryKilled: false });
});

test("a command that keeps writing outlives the idle limit", async () => {
  const chatty = "let n = 0; const t = setInterval(() => { console.log(++n); if (n === 8) { clearInterval(t); process.exit(0); } }, 300);";
  const result = await spawnGroup([process.execPath, "-e", chatty], { cwd: process.cwd(), timeoutSec: 10, idleTimeoutSec: 1 });
  expect(result).toEqual({ stdout: "1\n2\n3\n4\n5\n6\n7\n8\n", stderr: "", code: 0, timedOut: false, memoryKilled: false });
});

test("a command that goes silent is stopped at the idle limit and keeps its earlier output", async () => {
  const started = Date.now();
  const silent = "console.log('first'); setInterval(() => {}, 1000);";
  const result = await spawnGroup([process.execPath, "-e", silent], { cwd: process.cwd(), timeoutSec: 30, idleTimeoutSec: 1 });
  expect(result.stdout).toBe("first\n");
  expect(result.timedOut).toBe(true);
  expect(result.stalled).toBe(true);
  expect(Date.now() - started).toBeLessThan(10_000);
});

for (const mode of ["abort", "timeout"] as const) {
  test(`${mode} escalates against a descendant after its leader exits`, async () => {
    const dir = await temp();
    const marker = join(dir, "pid");
    const leader = `Bun.spawn([process.execPath, '-e', ${JSON.stringify(stubborn)}, ${JSON.stringify(marker)}], {stdout:'ignore', stderr:'ignore'}); setInterval(() => {}, 1000);`;
    const controller = new AbortController();
    const running = spawnGroup([process.execPath, "-e", leader], { cwd: dir, timeoutSec: mode === "timeout" ? 1 : 30, signal: controller.signal });
    let pid = 0;
    await until(async () => { try { pid = Number(await readFile(marker, "utf8")); return pid > 0; } catch { return false; } });
    pids.push(pid);
    if (mode === "abort") controller.abort();
    const result = await running;
    expect(result.timedOut).toBe(mode === "timeout");
    await until(() => stopped(pid), 13000);
  }, 18000);
}

for (const termination of ["exit", "SIGINT", "SIGTERM"] as const) {
  test(`parent ${termination} kills its live detached group`, async () => {
    const dir = await temp();
    const marker = join(dir, "pid");
    const moduleUrl = new URL("./omp-spawn.ts", import.meta.url).href;
    const script = `import { spawnGroup } from ${JSON.stringify(moduleUrl)}; void spawnGroup([process.execPath, '-e', ${JSON.stringify(stubborn)}, ${JSON.stringify(marker)}], {cwd:${JSON.stringify(dir)}, timeoutSec:60}); ${termination === "exit" ? `setTimeout(() => process.exit(23), 750);` : ""}`;
    const parent = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "pipe" });
    pids.push(parent.pid);
    let pid = 0;
    await until(async () => { try { pid = Number(await readFile(marker, "utf8")); return pid > 0; } catch { return false; } });
    pids.push(pid);
    if (termination !== "exit") parent.kill(termination);
    const code = await parent.exited;
    if (termination === "exit") expect(code).toBe(23);
    else expect(parent.signalCode).toBe(termination);
    await until(() => stopped(pid));
  }, 6000);
}

test("env overlays process.env", async () => {
  const result = await spawnGroup(
    [process.execPath, "-e", "process.stdout.write(`${process.env.FLUX_SPAWN_MARK}\\n${process.env.HOME ?? ''}`)"],
    { cwd: process.cwd(), timeoutSec: 5, env: { FLUX_SPAWN_MARK: "mark-ok" } },
  );
  expect(result.code).toBe(0);
  expect(result.memoryKilled).toBe(false);
  const [mark, home] = result.stdout.split("\n");
  expect(mark).toBe("mark-ok");
  expect((home ?? "").length).toBeGreaterThan(0);
});

test("exit 137 without our timeout is a memory kill, not a timeout", async () => {
  const result = await spawnGroup(["/bin/sh", "-c", "exit 137"], { cwd: process.cwd(), timeoutSec: 5 });
  expect(result.timedOut).toBe(false);
  expect(result.memoryKilled).toBe(true);
  expect(result.code).toBe(137);
});

test.skipIf(!memoryScopeAvailable())("a 100M scope kills a 400MB allocator and the unit is gone", async () => {
  const result = await spawnGroup(["python3", "-c", "b=bytearray(400_000_000)"], {
    cwd: process.cwd(),
    timeoutSec: 20,
    memoryMaxMB: 100,
  });
  expect(result.timedOut).toBe(false);
  expect(result.memoryKilled).toBe(true);
  expect(result.code).toBe(137);
  const listed = Bun.spawnSync(["systemctl", "--user", "list-units", "--all", "--no-legend", "--plain", `flux-spawn-${process.pid}-*.scope`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(listed.stdout.toString().trim()).toBe("");
}, 25000);

test.skipIf(!memoryScopeAvailable())("memory-scoped children run inside the shared capped tool slice", async () => {
  const result = await spawnGroup(["cat", "/proc/self/cgroup"], { cwd: process.cwd(), timeoutSec: 10, memoryMaxMB: 256 });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(`/orb.slice/${TOOL_SLICE}/flux-spawn-${process.pid}-`);
  const shown = Bun.spawnSync(["systemctl", "--user", "show", TOOL_SLICE, "-p", "MemoryMax", "-p", "MemorySwapMax"], { stdout: "pipe" });
  const maxMB = (await loadGlobalConfig()).tool_memory_max_mb ?? 5120;
  expect(shown.stdout.toString()).toBe(`MemoryMax=${maxMB * 1024 * 1024}\nMemorySwapMax=0\n`);
});

test("timeout kills a memory-scoped child that ignores SIGTERM", async () => {
  const dir = await temp();
  const marker = join(dir, "pid");
  const script = [
    "import os, signal, sys, time",
    "signal.signal(signal.SIGTERM, lambda *_: None)",
    "open(sys.argv[1], 'w').write(str(os.getpid()))",
    "while True:",
    "    time.sleep(0.2)",
  ].join("\n");
  const running = spawnGroup(["python3", "-c", script, marker], { cwd: dir, timeoutSec: 1, memoryMaxMB: 256 });
  let pid = 0;
  await until(async () => { try { pid = Number(await readFile(marker, "utf8")); return pid > 0; } catch { return false; } });
  pids.push(pid);
  const result = await running;
  expect(result.timedOut).toBe(true);
  expect(result.memoryKilled).toBe(false);
  await until(() => stopped(pid), 13000);
}, 18000);

test("memoryMaxMB without child bus env runs the command uncapped instead of failing on dbus", async () => {
  const result = await spawnGroup(
    [process.execPath, "--no-env-file", "-e", "console.log(process.env.XDG_RUNTIME_DIR ?? 'no bus')"],
    {
      cwd: process.cwd(),
      timeoutSec: 5,
      memoryMaxMB: 256,
      inheritEnv: false,
      env: { PATH: process.env.PATH },
    },
  );
  expect(result.code).toBe(0);
  expect(result.timedOut).toBe(false);
  expect(result.stdout.trim()).toBe("no bus");
  expect(result.stderr).toBe("");
});

test("a sanitized child with a runtime directory but no session bus still runs", async () => {
  const runtimeDir = await temp();
  const result = await spawnGroup(["/bin/sh", "-c", "printf '%s' \"$XDG_RUNTIME_DIR\""], {
    cwd: process.cwd(),
    timeoutSec: 5,
    memoryMaxMB: 256,
    inheritEnv: false,
    env: { PATH: process.env.PATH, XDG_RUNTIME_DIR: runtimeDir },
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toBe(runtimeDir);
});

test.skipIf(!memoryScopeAvailable())("a sanitized child with the bus still receives its memory limit", async () => {
  const result = await spawnGroup(["/bin/sh", "-c", "cat /sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/memory.max"], {
    cwd: process.cwd(),
    timeoutSec: 20,
    memoryMaxMB: 100,
    inheritEnv: false,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
    },
  });
  expect(result.timedOut).toBe(false);
  expect(result.code).toBe(0);
  expect(result.stdout.trim()).toBe(String(100 * 1024 * 1024));
}, 25000);
