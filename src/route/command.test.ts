import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, test } from "bun:test";
import { routeCommand } from "./command.ts";

test("route separates CLI usage errors from unreadable input", async () => {
  for (const args of [[], ["unexpected"], ["--files"], ["--files", "--diff"], ["--lanes=x"]]) {
    expect(await routeCommand(args)).toBe(2);
  }
  expect(await routeCommand(["--help"])).toBe(0);
  expect(await routeCommand(["-h"])).toBe(0);
  expect(await routeCommand(["--files=/nonexistent/flux-route.json"])).toBe(1);
  expect(await routeCommand(["--diff", "/nonexistent/flux-route.patch"])).toBe(1);
});

test("route CLI validates JSON entries and options and writes a usable plan", async () => {
  const dir = await mkdtemp(join(tmpdir(), "route-command-"));
  const input = join(dir, "files.json");
  const out = join(dir, "plan.json");
  const run = async (args: string[]) => {
    const proc = Bun.spawn(["bun", "src/route/command.ts", ...args], {
      stdout: "pipe", stderr: "pipe",
      env: { ...process.env, FLUX_REVIEW_TYPESAFE_API_KEY: "test", FLUX_REVIEW_OPENAI_DECISIONS_API_KEY: "test", FLUX_REVIEW_MERCURY_API_KEY: "test" },
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, code };
  };
  try {
    for (const value of [{}, [null], [3], [[]], [{}], [{ path: 3 }], [{ path: "" }]]) {
      await Bun.write(input, JSON.stringify(value));
      const result = await run([`--files=${input}`]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("cannot read input:");
    }
    await Bun.write(input, JSON.stringify([{ path: "x", added: 40, removed: 2, patch: "+hello" }]));
    for (const args of [["--decide", "bogus"], ["--criticality", "maybe"]]) {
      const result = await run(["--files", input, ...args]);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("must be");
    }
    for (const mode of ["none", "jev", "openai", "mercury"]) {
      // Empty input exercises mode validation without requiring a live provider.
      await Bun.write(input, "[]");
      const result = await run([`--files=${input}`, `--decide=${mode}`, "--criticality=off"]);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ clusters: [] });
      expect(result.stderr).toContain(`decide=${mode} calls=0 errors=0 cost_usd=0.000000`);
    }
    await Bun.write(input, JSON.stringify([{ path: "x", added: 40, removed: 2, patch: "+hello" }]));
    const result = await run(["--files", relative(process.cwd(), input), "--lanes", " a, , b,", "--criticality", "on", "--out", out]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("clusters=1 files=1 decide=none calls=0 errors=0 cost_usd=0.000000");
    expect(JSON.parse(await Bun.file(out).text()).clusters[0]).toMatchObject({ files: ["x"], lanes: ["a", "b"], critical_finder: true });
    const failed = await run(["--files", input, "--rules", join(dir, "missing.yml")]);
    expect(failed.code).toBe(1);
    for (const [row, lanes] of [
      [{ path: "pkg/a.go", added: 20, removed: 1 }, ["correctness", "security"]],
      [{ path: "pkg/a.go", added: 20 }, ["correctness"]],
      [{ path: "pkg/a.go", removed: 20 }, ["correctness"]],
      [{ path: "pkg/a.go", added: 40, patch: "+ go func() {}" }, ["correctness", "security"]],
    ] as const) {
      await Bun.write(input, JSON.stringify([row]));
      const actual = await run(["--files", input, "--lanes=correctness,security"]);
      expect(actual.code).toBe(0);
      const cluster = JSON.parse(actual.stdout).clusters[0];
      expect(cluster.lanes).toEqual(lanes);
      if ("patch" in row) expect(cluster.tags).toContain("concurrency");
    }
  } finally {
    await Bun.spawn(["trash", "--", dir]).exited;
  }
});
