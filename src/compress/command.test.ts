import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compressCommand } from "./command.ts";

// Exit statuses and emitted artifacts are the CLI's consumer-visible contract.
test("compression rejects malformed flags and budgets before reading input", async () => {
  for (const args of [[], ["unexpected"], ["--diff"], ["--diff", "--budget"], ["--diff=x"], ["--budget=2"], ["--diff=x", "--budget=-1"], ["--diff=x", "--budget=NaN"]]) {
    expect(await compressCommand(args)).toBe(2);
  }
  expect(await compressCommand(["--help"])).toBe(0);
  expect(await compressCommand(["-h"])).toBe(0);
  expect(await compressCommand(["--diff=/nonexistent/flux-mutation.patch", "--budget=1k"])).toBe(1);
});

test("compression writes budget-limited artifacts for decimal and suffixed budgets", async () => {
  const root = mkdtempSync(join(tmpdir(), "flux-compress-mutation-"));
  try {
    const input = join(root, "input.patch");
    const out = join(root, "out.json");
    await Bun.write(input, "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-old\n+new\n");
    for (const budget of ["1000", "1k", "0.001M", "1000.9"]) {
      expect(await compressCommand([`--diff=${input}`, `--budget=${budget}`, "--per-file-cap=1", `--out=${out}`])).toBe(0);
      const result = await Bun.file(out).json();
      expect(result.files.map((f: { path: string }) => f.path)).toEqual(["x.ts"]);
      expect(result.files[0].patch).toContain("+new");
      expect(result.dropped).toEqual([]);
    }
    expect(await compressCommand(["--diff", input, "--budget", "0", "--out", out])).toBe(0);
    const empty = await Bun.file(out).json();
    expect(empty.files).toEqual([]);
    expect(empty.total_tokens).toBe(0);
    expect(await compressCommand(["--diff", input, "--budget", "1000", "--per-file-cap", "NaN"])).toBe(2);
  } finally {
    const cleanup = Bun.spawn(["trash", "--", root]);
    await cleanup.exited;
  }
});

test("compression CLI honours k budgets exactly, explicit caps, head trees, and argv", async () => {
  const root = mkdtempSync(join(tmpdir(), "flux-compress-cli-"));
  try {
    const out = join(root, "out.json");
    const head = "diff --git a/x.txt b/x.txt\n--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n+";
    for (const [chars, kept] of [[4000, true], [4001, false]] as const) {
      const input = join(root, `exact-${chars}.patch`);
      await Bun.write(input, `${head}${"a".repeat(chars - head.length - 1)}\n`);
      expect(await compressCommand([`--diff=${input}`, "--budget=1k", "--per-file-cap=1", `--out=${out}`])).toBe(0);
      expect((await Bun.file(out).json()).files.length).toBe(kept ? 1 : 0);
    }

    expect(await compressCommand(["--diff", "--budget", "--budget=5"])).toBe(2);

    const twoHunks = join(root, "two.patch");
    await Bun.write(
      twoHunks,
      `diff --git a/y.txt b/y.txt\n--- a/y.txt\n+++ b/y.txt\n@@ -1 +1 @@\n+${"a".repeat(800)}\n@@ -50 +50 @@\n+${"b".repeat(800)}\n`,
    );
    expect(await compressCommand([`--diff=${twoHunks}`, "--budget=1000", "--per-file-cap=1", `--out=${out}`])).toBe(0);
    expect((await Bun.file(out).json()).dropped).toEqual([]);

    const tree = join(root, "tree");
    await Bun.write(join(tree, "pkg/p.go"), "package p\n\nfunc Target() {\n\ta := 2\n\tunchangedBody()\n}\n");
    const goDiff = join(root, "go.patch");
    await Bun.write(goDiff, "diff --git a/pkg/p.go b/pkg/p.go\n--- a/pkg/p.go\n+++ b/pkg/p.go\n@@ -4,1 +4,1 @@\n-\ta := 1\n+\ta := 2\n");
    expect(await compressCommand([`--diff=${goDiff}`, "--budget=1000", `--head-tree=${tree}`, `--out=${out}`])).toBe(0);
    expect((await Bun.file(out).json()).files[0].patch).toContain("unchangedBody()");

    const proc = Bun.spawn(["bun", join(import.meta.dir, "command.ts"), `--diff=${twoHunks}`, "--budget=1k", `--out=${out}`], {
      stdout: "ignore",
      stderr: "ignore",
    });
    expect(await proc.exited).toBe(0);
  } finally {
    const cleanup = Bun.spawn(["trash", "--", root]);
    await cleanup.exited;
  }
});
