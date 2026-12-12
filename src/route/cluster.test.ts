import { describe, expect, test } from "bun:test";
import { clusterFiles, clusterId, countDiffLines, filesFromDiff } from "./cluster.ts";
import { eligibilitySignature } from "./eligibility.ts";
import type { RouteFile } from "./types.ts";

function f(path: string, added = 1, removed = 0): RouteFile {
  return { path, added, removed };
}

describe("clusterId", () => {
  test("Go files cluster by package directory", () => {
    expect(clusterId("integrations/providers/acme/delivery.go")).toBe("integrations/providers/acme");
    expect(clusterId("jobs/internal/scheduler/scheduler.go")).toBe("jobs/internal/scheduler");
    expect(clusterId("main.go")).toBe(".");
  });

  test("non-Go files cluster by top-level feature dir", () => {
    expect(clusterId("docs/knowledge-base/foo.md")).toBe("docs");
    expect(clusterId("deployments/apps/api/values.yaml")).toBe("deployments");
    expect(clusterId("go.mod")).toBe(".");
    expect(clusterId("./reporting/api/swagger.yaml")).toBe("reporting");
  });
});

describe("clusterFiles", () => {
  test("groups mixed files and sorts cluster ids", () => {
    const drafts = clusterFiles([
      f("z/pkg/a.go"),
      f("docs/a.md"),
      f("z/pkg/b.go"),
      f("docs/b.md"),
    ]);
    expect(drafts.map(d => d.id)).toEqual(["docs", "z/pkg"]);
    expect(drafts[0]!.files.map(x => x.path)).toEqual(["docs/a.md", "docs/b.md"]);
    expect(drafts[1]!.files.map(x => x.path)).toEqual(["z/pkg/a.go", "z/pkg/b.go"]);
  });

  test("sums added and removed per cluster", () => {
    const [d] = clusterFiles([f("pkg/a.go", 3, 1), f("pkg/b.go", 2, 4)]);
    expect(d!.added).toBe(5);
    expect(d!.removed).toBe(5);
  });

  test("splits a directory when files have different eligibility signatures", () => {
    const drafts = clusterFiles(
      [f("src/a.go"), f("src/script.py"), f(".tooling/kits/manifest.yaml")],
      undefined,
      path => {
        if (path.endsWith(".go")) return new Set(["correctness", "docs-kb", "hygiene", "runtime", "security", "tests"]);
        return new Set(["docs-kb", "other-code"]);
      },
    );
    const ids = drafts.map(d => d.id).sort();
    expect(ids).toEqual([
      ".tooling",
      `src~${eligibilitySignature(["correctness", "docs-kb", "hygiene", "runtime", "security", "tests"])}`,
      `src~${eligibilitySignature(["docs-kb", "other-code"])}`,
    ]);
    const kits = drafts.find(d => d.id === ".tooling")!;
    expect(kits.files.map(x => x.path)).toEqual([".tooling/kits/manifest.yaml"]);
    expect(kits.eligible).toEqual(["docs-kb", "other-code"]);
  });

});

describe("filesFromDiff", () => {
  test("counts + and - lines and keeps per-file patch", () => {
    const patch = `diff --git a/pkg/a.go b/pkg/a.go
index 111..222 100644
--- a/pkg/a.go
+++ b/pkg/a.go
@@ -1,2 +1,3 @@
 keep
-old
+new
+more
`;
    expect(countDiffLines(patch)).toEqual({ added: 2, removed: 1 });
    const files = filesFromDiff(patch);
    expect(files).toHaveLength(1);
    expect(files[0]!.path).toBe("pkg/a.go");
    expect(files[0]!.added).toBe(2);
    expect(files[0]!.removed).toBe(1);
    expect(files[0]!.patch?.includes("diff --git")).toBe(true);
  });
});

test("normalized duplicate paths contribute churn only once", () => {
  expect(clusterFiles([f("./pkg/a.go", 3, 2), f("pkg/a.go", 100, 100)])).toEqual([
    { id: "pkg", files: [f("pkg/a.go", 3, 2)], added: 3, removed: 2 },
  ]);
  expect(clusterId("")).toBe(".");
  expect(clusterFiles([])).toEqual([]);
});

test("diff parsing keeps the first occurrence of a repeated path", () => {
  const first = "diff --git a/pkg/a.go b/pkg/a.go\n--- a/pkg/a.go\n+++ b/pkg/a.go\n@@ -1 +1 @@\n-old\n+new\n";
  const second = "diff --git a/pkg/a.go b/pkg/a.go\n--- a/pkg/a.go\n+++ b/pkg/a.go\n@@ -2 +2 @@\n+extra\n";
  expect(filesFromDiff(first + second)).toEqual([
    { path: "pkg/a.go", added: 1, removed: 1, patch: first },
  ]);
});
