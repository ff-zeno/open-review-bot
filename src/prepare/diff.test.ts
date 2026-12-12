import { describe, expect, test } from "bun:test";
import { combineChangedFiles, parseAddedLines, parseDiffHunks, splitUnifiedDiff } from "./diff.ts";

const PATCH = `diff --git a/foo.go b/foo.go
index 1111111..2222222 100644
--- a/foo.go
+++ b/foo.go
@@ -1,3 +1,4 @@
 package foo
+import "bar"
 
 func A() {}
@@ -10,2 +11,2 @@ func A() {}
-func B() {}
+func B2() {}
diff --git a/deleted.go b/deleted.go
deleted file mode 100644
--- a/deleted.go
+++ /dev/null
@@ -1,2 +0,0 @@
-package deleted
-func X() {}
diff --git a/new.go b/new.go
new file mode 100644
--- /dev/null
+++ b/new.go
@@ -0,0 +1,3 @@
+package new
+
+func N() {}
diff --git a/one.go b/one.go
index aaa..bbb 100644
--- a/one.go
+++ b/one.go
@@ -4 +5 @@
-old
+new
`;

describe("parseDiffHunks", () => {
  test("collects inclusive head-side ranges and skips deleted-only hunks", () => {
    const hunks = parseDiffHunks(PATCH);
    expect(hunks["foo.go"]).toEqual([
      [1, 4],
      [11, 12],
    ]);
    expect(hunks["new.go"]).toEqual([[1, 3]]);
    expect(hunks["one.go"]).toEqual([[5, 5]]);
    expect(hunks["deleted.go"]).toBeUndefined();
  });

  test("splitUnifiedDiff uses the b/ path", () => {
    const files = splitUnifiedDiff(PATCH).map(f => f.path);
    expect(files).toEqual(["foo.go", "deleted.go", "new.go", "one.go"]);
  });
});

describe("parseAddedLines", () => {
  test("collects only + lines, not hunk context or deletions", () => {
    const added = parseAddedLines(PATCH);
    expect([...added["foo.go"]!].sort((a, b) => a - b)).toEqual([2, 11]);
    expect([...added["new.go"]!].sort((a, b) => a - b)).toEqual([1, 2, 3]);
    expect([...added["one.go"]!].sort((a, b) => a - b)).toEqual([5]);
    expect(added["deleted.go"]).toBeUndefined();
  });

  test("context lines inside a hunk are not added", () => {
    const added = parseAddedLines(PATCH);
    expect(added["foo.go"]!.has(1)).toBe(false);
    expect(added["foo.go"]!.has(3)).toBe(false);
    expect(added["foo.go"]!.has(4)).toBe(false);
  });
});

describe("combineChangedFiles", () => {
  test("pairs name-status with numstat including renames", () => {
    const files = combineChangedFiles("M\tfoo.go\nR100\told.go\tnew.go\n", "1\t1\tfoo.go\n2\t0\told.go => new.go\n");
    expect(files).toEqual([
      { path: "foo.go", status: "M", added: 1, deleted: 1 },
      { path: "new.go", status: "R100", added: 2, deleted: 0 },
    ]);
  });
});
