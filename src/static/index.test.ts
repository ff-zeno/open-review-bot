import { afterAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runStatic, type RunStaticOpts } from "./index.ts";

const PATCH = `diff --git a/modA/a.go b/modA/a.go
--- a/modA/a.go
+++ b/modA/a.go
@@ -1,1 +1,2 @@
 package a
+func NewDead() {}
`;

// Fake deadcode: logs "<tree side> <module>" per call; head reports one extra unreachable func.
const FAKE = `#!/bin/sh
side=base; case "$PWD" in */head/*) side=head;; esac
echo "$side $(basename "$PWD")" >> "$PWD/../../calls.log"
if [ -f "$PWD/FAIL" ]; then echo boom >&2; exit 3; fi
if [ -f "$PWD/OOM" ]; then exit 137; fi
if [ "$GOMAXPROCS" != 2 ] || [ "$GOMEMLIMIT" != 1536MiB ]; then echo "deadcode env missing" >&2; exit 3; fi
if [ -f "$PWD/HANG" ]; then sleep 60; fi
if [ -f "$PWD/../../TRACE" ]; then echo start >> "$PWD/../../trace.log"; sleep 0.3; echo end >> "$PWD/../../trace.log"; fi
if [ "$side" = head ]; then
  echo '[{"Funcs":[{"Name":"Old","Position":{"File":"a.go","Line":1}},{"Name":"NewDead","Position":{"File":"a.go","Line":2}}]}]'
else
  echo '[{"Funcs":[{"Name":"Old","Position":{"File":"a.go","Line":1}}]}]'
fi
`;

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await Bun.$`trash -- ${d}`.quiet().nothrow();
});

async function gitHead(dir: string): Promise<string> {
  await Bun.$`git init`.cwd(dir).quiet();
  await Bun.$`git -c user.email=t@t -c user.name=t -c commit.gpgsign=false add -A`.cwd(dir).quiet();
  await Bun.$`git -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -m init`.cwd(dir).quiet();
  return (await Bun.$`git rev-parse HEAD`.cwd(dir).text()).trim();
}

async function fixture(): Promise<{ opts: RunStaticOpts; log: string }> {
  const root = await mkdtemp(join(tmpdir(), "static-"));
  dirs.push(root);
  for (const side of ["base", "head"]) {
    for (const mod of ["modA", "modB"]) {
      await mkdir(join(root, side, mod), { recursive: true });
      await writeFile(join(root, side, mod, "a.go"), "package a\nfunc NewDead() {}\n");
    }
  }
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin/deadcode"), FAKE);
  await chmod(join(root, "bin/deadcode"), 0o755);
  const log = join(root, "calls.log");
  const baseSha = await gitHead(join(root, "base"));
  return {
    log,
    opts: {
      root,
      ruleDir: join(root, "rules"),
      headDir: join(root, "head"),
      baseDir: join(root, "base"),
      deadcodeModules: ["modA", "modB"],
      diffPatch: PATCH,
      toolsBin: join(root, "bin"),
      baseSha,
      cacheDir: join(root, "cache"),
    },
  };
}

async function calls(log: string): Promise<string[]> {
  const f = Bun.file(log);
  return (await f.exists()) ? (await f.text()).split("\n").filter(l => l.length > 0).sort() : [];
}

describe("runStatic deadcode", () => {
  test("runs and caches the root module for root and nested changes", async () => {
    const { opts } = await fixture();
    for (const side of ["base", "head"]) {
      await writeFile(join(opts.root, side, "a.go"), "package a\nfunc NewDead() {}\n");
    }
    const log = join(opts.root, "root-calls.log");
    await writeFile(join(opts.toolsBin, "deadcode"), `#!/bin/sh
echo "$PWD" >> ${JSON.stringify(log)}
case "$PWD" in
  */head) echo '[{"Funcs":[{"Name":"NewDead","Position":{"File":"a.go","Line":2}}]}]' ;;
  *) echo '[]' ;;
esac
`);
    const patch = PATCH.replaceAll("modA/", "");
    const rootOpts = { ...opts, deadcodeModules: ["."], diffPatch: patch };
    const cold = await runStatic(rootOpts);
    expect(cold.errors.filter(e => e.startsWith("deadcode"))).toEqual([]);
    expect(cold.candidates.map(c => c.file)).toEqual(["a.go"]);
    expect(await readdir(opts.cacheDir!)).toHaveLength(1);
    const warm = await runStatic(rootOpts);
    expect(warm.candidates).toEqual(cold.candidates);
    expect(await calls(log)).toEqual([opts.baseDir!, opts.headDir, opts.headDir].sort());
    const nested = await runStatic({ ...rootOpts, diffPatch: PATCH });
    expect(nested.errors.filter(e => e.startsWith("deadcode"))).toEqual([]);
    expect(await calls(log)).toHaveLength(4);
  });

  test("skips untouched modules, caches base by sha, and cached results equal uncached", async () => {
    const { opts, log } = await fixture();
    const cold = await runStatic(opts);
    expect(await calls(log)).toEqual(["base modA", "head modA"]);
    const dead = cold.candidates.filter(c => c.file === "modA/a.go");
    expect(dead).toHaveLength(1);
    expect(dead[0]!.problem).toContain("NewDead");
    expect(cold.candidates.some(c => c.file.startsWith("modB/"))).toBe(false);
    expect(await readdir(opts.cacheDir!)).toHaveLength(1);

    await Bun.write(log, "");
    const warm = await runStatic(opts);
    expect(await calls(log)).toEqual(["head modA"]);
    expect(warm.candidates).toEqual(cold.candidates);
  });

  test("concurrent reviews run one deadcode at a time and share one base run", async () => {
    const { opts, log } = await fixture();
    await writeFile(join(opts.root, "TRACE"), "");
    const [a, b] = await Promise.all([runStatic(opts), runStatic(opts)]);
    const trace = (await Bun.file(join(opts.root, "trace.log")).text()).trim().split("\n");
    expect(trace).toEqual(["start", "end", "start", "end", "start", "end"]);
    expect(await calls(log)).toEqual(["base modA", "head modA", "head modA"]);
    expect(b.candidates).toEqual(a.candidates);
    expect(a.candidates.filter(c => c.file === "modA/a.go")).toHaveLength(1);
  });

  test("another base sha misses the cache; no base sha disables it", async () => {
    const { opts, log } = await fixture();
    await runStatic(opts);
    await Bun.write(log, "");
    await runStatic({ ...opts, baseSha: "def456" });
    expect(await calls(log)).toEqual(["base modA", "head modA"]);
    await Bun.write(log, "");
    await runStatic({ ...opts, baseSha: null });
    await runStatic({ ...opts, baseSha: null });
    expect(await calls(log)).toEqual(["base modA", "base modA", "head modA", "head modA"]);
  });

  test("mismatched base tree does not write cache under the given baseSha", async () => {
    const { opts } = await fixture();
    const r = await runStatic({ ...opts, baseSha: "abc123" });
    expect(r.candidates.filter(c => c.file === "modA/a.go")).toHaveLength(1);
    let cached: string[] = [];
    try {
      cached = await readdir(opts.cacheDir!);
    } catch {
      cached = [];
    }
    expect(cached).toHaveLength(0);
  });

  test("no touched module runs nothing", async () => {
    const { opts, log } = await fixture();
    const r = await runStatic({ ...opts, diffPatch: PATCH.replaceAll("modA/", "other/") });
    expect(await calls(log)).toEqual([]);
    expect(r.candidates).toEqual([]);
  });

  test("a failed base run suppresses that module's candidates, records an error, and is not cached", async () => {
    const { opts, log } = await fixture();
    await writeFile(join(opts.baseDir!, "modA/FAIL"), "");
    const both = PATCH + PATCH.replaceAll("modA/", "modB/");
    const r = await runStatic({ ...opts, diffPatch: both });
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.candidates.some(c => c.file.startsWith("modA/"))).toBe(false);
    expect(r.candidates.filter(c => c.file === "modB/a.go")).toHaveLength(1);
    await Bun.write(log, "");
    await runStatic({ ...opts, diffPatch: both });
    expect(await calls(log)).toContain("base modA");
  });

  test("a memory-killed base run suppresses that module's candidates, records an error, and is not cached", async () => {
    const { opts, log } = await fixture();
    await writeFile(join(opts.baseDir!, "modA/OOM"), "");
    const both = PATCH + PATCH.replaceAll("modA/", "modB/");
    const r = await runStatic({ ...opts, diffPatch: both });
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.candidates.some(c => c.file.startsWith("modA/"))).toBe(false);
    expect(r.candidates.filter(c => c.file === "modB/a.go")).toHaveLength(1);
    await Bun.write(log, "");
    await runStatic({ ...opts, diffPatch: both });
    expect(await calls(log)).toContain("base modA");
  });

  // Real 1s deadline: spawnGroup wall clock against a child that ignores the test clock.
  test("cmd timeout records an error, suppresses the module, and is not cached", async () => {
    const { opts, log } = await fixture();
    await writeFile(join(opts.baseDir!, "modA/HANG"), "");
    const both = PATCH + PATCH.replaceAll("modA/", "modB/");
    const r = await runStatic({ ...opts, diffPatch: both, timeoutSec: 1 });
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.candidates.some(c => c.file.startsWith("modA/"))).toBe(false);
    expect(r.candidates.filter(c => c.file === "modB/a.go")).toHaveLength(1);
    await Bun.write(log, "");
    await runStatic({ ...opts, diffPatch: both, timeoutSec: 1 });
    expect(await calls(log)).toContain("base modA");
  });

  test("abort records an error, suppresses candidates, and is not cached", async () => {
    const { opts, log } = await fixture();
    const ac = new AbortController();
    ac.abort();
    const r = await runStatic({ ...opts, signal: ac.signal });
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.candidates.some(c => c.file.startsWith("modA/"))).toBe(false);
    await Bun.write(log, "");
    const again = await runStatic(opts);
    expect(await calls(log)).toContain("base modA");
    expect(again.candidates.filter(c => c.file === "modA/a.go")).toHaveLength(1);
  });

  // Real 1s deadline: spawnGroup wall clock against a child that ignores the test clock.
  test("opengrep timeout is recorded and yields no opengrep candidates", async () => {
    const { opts } = await fixture();
    await writeFile(join(opts.toolsBin, "opengrep"), "#!/bin/sh\nsleep 60\n");
    await chmod(join(opts.toolsBin, "opengrep"), 0o755);
    const r = await runStatic({ ...opts, timeoutSec: 1 });
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.candidates.filter(c => c.file === "modA/a.go")).toHaveLength(1);
  });

  test("opengrep memory kill is recorded and yields no opengrep candidates", async () => {
    const { opts } = await fixture();
    await writeFile(join(opts.toolsBin, "opengrep"), "#!/bin/sh\nexit 137\n");
    await chmod(join(opts.toolsBin, "opengrep"), 0o755);
    const r = await runStatic(opts);
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.candidates.filter(c => c.file === "modA/a.go")).toHaveLength(1);
  });
});

  test("defaults cacheDir to <root>/.cache/open-review-bot/static", async () => {
    const { opts } = await fixture();
    const { cacheDir: _omit, ...rest } = opts;
    await runStatic(rest);
    const entries = await readdir(join(opts.root, ".cache/open-review-bot/static"));
    expect(entries.length).toBeGreaterThan(0);
  });

test("case: PILOT-003 installed opengrep yields candidates; missing optional tool is recorded and not fatal", async () => {
  const { opts } = await fixture();
  const toolsBin = join(opts.root, "only-opengrep");
  await mkdir(toolsBin);
  await writeFile(
    join(toolsBin, "opengrep"),
    `#!/bin/sh
cat <<'EOF'
{"results":[{"check_id":"rules.demo.unused-func","path":"modA/a.go","start":{"line":2},"end":{"line":2},"extra":{"message":"NewDead is unused","lines":"func NewDead() {}","severity":"WARNING","metadata":{"title":"Unused function","severity":"MEDIUM","category":"hygiene"}}}]}
EOF
`,
  );
  await chmod(join(toolsBin, "opengrep"), 0o755);
  const r = await runStatic({ ...opts, toolsBin });
  expect(r.errors.some(e => e.includes("deadcode: not found"))).toBe(true);
  expect(r.errors.some(e => e.startsWith("opengrep:"))).toBe(false);
  expect(r.candidates).toMatchObject([
    { source: "static", file: "modA/a.go", line: 2, title: "Unused function", origin: "opengrep:unused-func" },
  ]);
  const missing = await runStatic({ ...opts, deadcodeModules: [] });
  expect(missing.errors.some(e => e.startsWith("opengrep: not found"))).toBe(true);
  expect(missing.candidates).toEqual([]);
});
