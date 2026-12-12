import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedRanges, relatedCode } from "./relmap.ts";
import type { Loc, RelatedMap } from "./types.ts";

const TREE = join(import.meta.dir, "fixtures/gotree");
const BIG = { maxBytesPerFile: 100_000 };
const at = (l: Loc) => `${l.file}:${l.line}`;

describe("relatedCode", () => {
  test("resolves aliased cross-package callees and ranks production callers before tests", async () => {
    const map = await relatedCode(TREE, [{ path: "pkg/a/a.go", lines: [[12, 12]] }], BIG);
    const [compute, ...rest] = map["pkg/a/a.go"]!;
    expect(rest).toEqual([]);
    expect(compute!.symbol).toBe("Compute");
    expect(compute!.callees.map(at).sort()).toEqual(["pkg/a/a.go:16", "pkg/b/b.go:6"]);
    expect(compute!.callers.map(l => `${at(l)} ${l.symbol}`)).toEqual([
      "pkg/a/a.go:19 Store.Save",
      "cmd/app/main.go:12 main",
      "pkg/a/a_test.go:6 TestCompute",
    ]);
  });

  test("unexported methods resolve only within their own package", async () => {
    const map = await relatedCode(
      TREE,
      [
        { path: "pkg/a/a.go", lines: [[20, 20]] },
        { path: "pkg/b/b.go", lines: [[15, 15]] },
      ],
      BIG,
    );
    const save = map["pkg/a/a.go"]!.find(s => s.symbol === "Store.Save")!;
    expect(save.callees.map(l => l.symbol)).toContain("Store.flush");
    expect(save.callees.map(l => l.symbol)).not.toContain("Thing.flush");
    const flush = map["pkg/b/b.go"]!.find(s => s.symbol === "Thing.flush")!;
    expect(flush.kind).toBe("method");
    expect(flush.callers.map(l => l.symbol)).toEqual(["Thing.Run"]);
  });

  test("calls through the method receiver resolve to that receiver type's own method", async () => {
    const map = await relatedCode(
      TREE,
      [
        { path: "pkg/a/a.go", lines: [[20, 20], [26, 26], [30, 30]] },
      ],
      BIG,
    );
    const syms = map["pkg/a/a.go"]!;
    const save = syms.find(s => s.symbol === "Store.Save")!;
    expect(save.callees.filter(l => l.symbol?.endsWith(".flush")).map(at)).toEqual(["pkg/a/a.go:26"]);
    expect(syms.find(s => s.symbol === "Store.flush")!.callers.map(l => l.symbol)).toEqual(["Store.Save"]);
    expect(syms.find(s => s.symbol === "Cache.flush")!.callers.map(l => l.symbol)).toEqual(["Cache.Reset"]);
  });

  test("exported methods are called from importing packages", async () => {
    const map = await relatedCode(TREE, [{ path: "pkg/b/b.go", lines: [[18, 18]] }], BIG);
    const run = map["pkg/b/b.go"]!.find(s => s.symbol === "Thing.Run")!;
    expect(run.callers.map(at)).toEqual(["cmd/app/main.go:14"]);
  });

  test("snippets stay within the per-file byte budget, callers are still listed", async () => {
    const changed = [{ path: "pkg/a/a.go", lines: [[12, 12]] as [number, number][] }];
    const none = await relatedCode(TREE, changed, { maxBytesPerFile: 0 });
    expect(none["pkg/a/a.go"]![0]!.snippets).toEqual([]);
    expect(none["pkg/a/a.go"]![0]!.callers.length).toBe(3);

    const full = await relatedCode(TREE, changed, BIG);
    const sizes = full["pkg/a/a.go"]![0]!.snippets.map(s => Buffer.byteLength(s.text));
    expect(sizes.length).toBe(5);
    const budget = sizes.reduce((a, b) => a + b, 0) - 1;
    const capped = await relatedCode(TREE, changed, { maxBytesPerFile: budget });
    const cappedBytes = capped["pkg/a/a.go"]![0]!.snippets.reduce((n, s) => n + Buffer.byteLength(s.text), 0);
    expect(cappedBytes).toBeLessThanOrEqual(budget);
    expect(capped["pkg/a/a.go"]![0]!.snippets.length).toBeLessThan(5);
  });

  test("snippet text is verbatim and starts at loc.line", async () => {
    const map = await relatedCode(TREE, [{ path: "pkg/a/a.go", lines: [[12, 12]] }], BIG);
    const helper = map["pkg/a/a.go"]![0]!.snippets.find(s => s.loc.file === "pkg/b/b.go")!;
    expect(helper.loc.line).toBe(6);
    expect(helper.text).toBe("func Helper(n int) int {\n\tif n > Limit {\n\t\treturn Limit\n\t}\n\treturn n\n}");
  });

  test("code the changed ranges fully cover gets no snippet", async () => {
    const map = await relatedCode(TREE, [{ path: "pkg/a/a.go", lines: [[12, 12], [16, 16]] }], BIG);
    const compute = map["pkg/a/a.go"]!.find(s => s.symbol === "Compute")!;
    expect(compute.callees.map(at)).toContain("pkg/a/a.go:16");
    expect(compute.snippets.map(s => at(s.loc))).not.toContain("pkg/a/a.go:16");
  });

  test("non-Go, missing, and declaration-free changes map to empty lists", async () => {
    const map = await relatedCode(
      TREE,
      [
        { path: "README.md", lines: [[1, 3]] },
        { path: "pkg/gone.go", lines: [[1, 1]] },
        { path: "pkg/a/a.go", lines: [[4, 6]] },
      ],
      BIG,
    );
    expect(map).toEqual({ "README.md": [], "pkg/gone.go": [], "pkg/a/a.go": [] });
  });

  test("excludes candidate files matching denyPaths and built-in denylist", async () => {
    const filtered = await relatedCode(TREE, [{ path: "pkg/a/a.go", lines: [[12, 12]] }], {
      ...BIG,
      denyPaths: ["pkg/b/**"],
    });
    const compute = filtered["pkg/a/a.go"]!.find(s => s.symbol === "Compute")!;
    expect(compute.callees.map(l => l.file)).not.toContain("pkg/b/b.go");
    expect(compute.snippets.map(s => s.loc.file)).not.toContain("pkg/b/b.go");
    expect(compute.callers.map(l => l.file)).toContain("cmd/app/main.go");

    const dir = mkdtempSync(join(tmpdir(), "relmap-deny-"));
    try {
      mkdirSync(join(dir, "pkg"));
      mkdirSync(join(dir, "secrets"));
      writeFileSync(join(dir, "go.mod"), "module example.com/test\n\ngo 1.21\n");
      writeFileSync(join(dir, "secrets", "keys.go"), "package secrets\n\nfunc Token() string { return \"secret\" }\n");
      writeFileSync(
        join(dir, "pkg", "app.go"),
        "package pkg\n\nimport \"example.com/test/secrets\"\n\nfunc Run() string { return secrets.Token() }\n",
      );
      const map = await relatedCode(dir, [{ path: "pkg/app.go", lines: [[5, 5]] }], BIG);
      const run = map["pkg/app.go"]!.find(s => s.symbol === "Run")!;
      expect(run.callees.map(l => l.file)).not.toContain("secrets/keys.go");
      expect(run.snippets.map(s => s.loc.file)).not.toContain("secrets/keys.go");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("changedRanges", () => {
  test("added lines merge, deletions mark the next head line, deleted files are skipped", () => {
    const patch = [
      "diff --git a/x.go b/x.go",
      "--- a/x.go",
      "+++ b/x.go",
      "@@ -1,6 +1,6 @@",
      " a",
      "+b",
      "+c",
      " d",
      "-e",
      " f",
      " g",
      "@@ -20,3 +20,2 @@",
      " h",
      "-i",
      " j",
      "diff --git a/gone.go b/gone.go",
      "--- a/gone.go",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-x",
      "-y",
      "",
    ].join("\n");
    expect(changedRanges(patch)).toEqual([{ path: "x.go", lines: [[2, 3], [5, 5], [21, 21]] }]);
  });
});

describe("changedRanges boundaries", () => {
  test("deletion at an empty head anchors line one and repeated deletions coalesce", () => {
    const patch = [
      "diff --git a/x.go b/x.go", "--- a/x.go", "+++ b/x.go",
      "@@ -1,2 +0,0 @@", "-first", "-second", "",
    ].join("\n");
    expect(changedRanges(patch)).toEqual([{ path: "x.go", lines: [[1, 1]] }]);
  });

  test("out-of-order hunks sort numerically and adjacent edits merge without filling gaps", () => {
    const patch = [
      "diff --git a/x.go b/x.go", "--- a/x.go", "+++ b/x.go",
      "@@ -10 +10 @@", "+ten",
      "@@ -2 +2 @@", "+two", "+three",
      "@@ -4 +4 @@", "+four",
      "@@ -6 +6 @@", "+six", "",
    ].join("\n");
    expect(changedRanges(patch)).toEqual([{ path: "x.go", lines: [[2, 4], [6, 6], [10, 10]] }]);
  });

  test("metadata-only changes and unchanged hunk lines produce no changed ranges", () => {
    expect(changedRanges([
      "diff --git a/x.go b/x.go", "--- a/x.go", "+++ b/x.go",
      "@@ -1 +1 @@", " unchanged", "\\ No newline at end of file", "",
    ].join("\n"))).toEqual([]);
  });
});

describe("relatedCode snippet selection", () => {
  const snips = (m: RelatedMap, path: string, sym: string) =>
    m[path]!.find(s => s.symbol === sym)!.snippets;

  test("first queued candidate is kept and referenced consts come after callers", async () => {
    const map = await relatedCode(TREE, [{ path: "pkg/b/b.go", lines: [[7, 7]] }], BIG);
    expect(snips(map, "pkg/b/b.go", "Helper").map(s => at(s.loc))).toEqual(["pkg/a/a.go:11", "pkg/b/b.go:3"]);
  });

  test("a snippet exactly the remaining budget still fits", async () => {
    const changed = [{ path: "pkg/b/b.go", lines: [[7, 7]] as [number, number][] }];
    const full = await relatedCode(TREE, changed, BIG);
    const first = snips(full, "pkg/b/b.go", "Helper")[0]!;
    const capped = await relatedCode(TREE, changed, { maxBytesPerFile: Buffer.byteLength(first.text) });
    expect(snips(capped, "pkg/b/b.go", "Helper")).toEqual([first]);
  });

  test("caller snippets include context around the reference", async () => {
    const map = await relatedCode(TREE, [{ path: "pkg/a/a.go", lines: [[12, 12]] }], BIG);
    const main = snips(map, "pkg/a/a.go", "Compute").find(s => s.loc.file === "cmd/app/main.go")!;
    expect(main.text.split("\n")[0]).toBe("func main() {");
    expect(main.text).toContain("a.Compute(3)");
  });

  test("a one-line gap in the changed ranges keeps the snippet", async () => {
    const map = await relatedCode(
      TREE,
      [
        { path: "pkg/a/a.go", lines: [[12, 12]] },
        { path: "pkg/b/b.go", lines: [[6, 7], [9, 11]] },
      ],
      BIG,
    );
    expect(snips(map, "pkg/a/a.go", "Compute").map(s => at(s.loc))).toContain("pkg/b/b.go:6");
  });

  test("changed ranges for one file given out of order still suppress covered snippets", async () => {
    for (const order of [[[11, 11]], [[9, 16]]].map((_, i, all) => (i === 0 ? all : [...all].reverse()))) {
      const map = await relatedCode(
        TREE,
        [{ path: "pkg/a/a.go", lines: [[12, 12]] }, ...order.map(r => ({ path: "cmd/app/main.go", lines: r as [number, number][] }))],
        BIG,
      );
      expect(snips(map, "pkg/a/a.go", "Compute").map(s => s.loc.file)).not.toContain("cmd/app/main.go");
    }
  });
});

describe("changedRanges single-character paths", () => {
  test("a file whose path is one character is still reported", () => {
    const patch = ["diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -1 +1 @@", "-a", "+b", ""].join("\n");
    expect(changedRanges(patch)).toEqual([{ path: "x", lines: [[1, 1]] }]);
  });
});
