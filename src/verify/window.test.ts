import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  WINDOW_RADIUS,
  buildWindow,
  candidateRels,
  findQuoteLine,
  loadCodeWindow,
  safeHeadPath,
  splitLines,
} from "./window.ts";

describe("safeHeadPath", () => {
  const head = "/tmp/head-tree";

  test("rejects empty, absolute, and parent segments", () => {
    expect(safeHeadPath(head, "")).toEqual({ error: "empty path" });
    expect("error" in safeHeadPath(head, "/etc/passwd")).toBe(true);
    expect("error" in safeHeadPath(head, "a/../../etc/passwd")).toBe(true);
    expect("error" in safeHeadPath(head, "..")).toBe(true);
  });

  test("resolves a relative file under head", () => {
    const got = safeHeadPath(head, "pkg/file.go");
    expect("path" in got).toBe(true);
    if ("path" in got) expect(got.path).toBe(join(head, "pkg/file.go"));
  });
});

describe("candidateRels", () => {
  test("strips a leading tree/ prefix as a fallback", () => {
    expect(candidateRels("tree/pkg/a.go")).toEqual(["tree/pkg/a.go", "pkg/a.go"]);
    expect(candidateRels("pkg/a.go")).toEqual(["pkg/a.go"]);
  });
});

describe("buildWindow", () => {
  const file = "f.go";
  const text = Array.from({ length: 50 }, (_, i) => `line-${i + 1}`).join("\n");

  test("marks the cited line and clips to the radius", () => {
    const { window, error } = buildWindow(file, text, 10, "line-10");
    expect(error).toBeUndefined();
    expect(window).toContain(">>");
    expect(window).toContain("10|line-10");
    expect(window).not.toContain("|line-31");
    const numbered = window.split("\n").filter(l => /\|line-\d+$/.test(l));
    expect(numbered.length).toBe(30);
  });

  test("expands to the enclosing func when one is present", () => {
    const src = [
      "package p",
      "func Other() {}",
      "func Target() {",
      "  a()",
      "  b()",
      "  cited()",
      "  c()",
      "}",
      "func Next() {}",
    ].join("\n");
    const { window, error } = buildWindow("f.go", src, 6, "cited()");
    expect(error).toBeUndefined();
    expect(window).toContain("func Target()");
    expect(window).toContain("6|  cited()");
    expect(window).not.toContain("func Next()");
    expect(window).not.toContain("func Other()");
  });

  test("past-EOF cited line windows the end and records an error", () => {
    const { window, error } = buildWindow(file, text, 99, "nope");
    expect(error).toMatch(/past end/);
    expect(window).toContain("50|line-50");
  });

  test("null line windows around the evidence quote", () => {
    const { window, error } = buildWindow(file, text, null, "line-40");
    expect(error).toBeUndefined();
    expect(window).toContain("40|line-40");
    expect(window).not.toContain("1|line-1");
  });

  test("null line with no quote windows the start and errors", () => {
    const { error } = buildWindow(file, text, null, "not-in-file");
    expect(error).toMatch(/evidence quote not found/);
  });

  test("appends a second snippet when the quote sits outside the cited window", () => {
    const { window } = buildWindow(file, text, 3, "line-40");
    expect(window).toContain("evidence quote at line 40");
    expect(window).toContain("3|line-3");
    expect(window).toContain("40|line-40");
  });

  test("empty file errors", () => {
    const { error, window } = buildWindow(file, "", 1, "x");
    expect(error).toBe("empty file");
    expect(window).toContain("(empty)");
  });
});

describe("findQuoteLine", () => {
  test("skips markdown fences and matches the first real line", () => {
    const lines = splitLines("package p\nfunc F() {\n  target()\n}");
    expect(findQuoteLine(lines, "```go\n  target()\n```")).toBe(3);
  });
});

describe("loadCodeWindow", () => {
  test("reads head files and falls back from tree/ prefix", async () => {
    const root = mkdtempSync(join(tmpdir(), "flux-verify-win-"));
    mkdirSync(join(root, "pkg"));
    writeFileSync(join(root, "pkg", "a.go"), "package pkg\nfunc A() {}\n");
    const hit = await loadCodeWindow(root, "tree/pkg/a.go", 2, "func A()");
    expect(hit.error).toBeUndefined();
    expect(hit.window).toContain("2|func A() {}");
    const miss = await loadCodeWindow(root, "nope.go", 1, "x");
    expect(miss.error).toMatch(/cannot read/);
    expect(miss.window).toBe("");
    const unsafe = await loadCodeWindow(root, "../secret", 1, "x");
    expect(unsafe.error).toMatch(/unsafe path/);
  });
});
