import { describe, expect, test } from "bun:test";
import { candidateId } from "../consolidate/candidates.ts";
import {
  changedHeadFiles,
  deadcodeCandidates,
  diffDeadcode,
  hitKey,
  locateDeadcodeFile,
  parseDeadcodeJson,
  parseDeadcodeText,
} from "./deadcode.ts";
import { clip, firstLines, normalizeRepoPath } from "./candidate.ts";

const PATCH = `diff --git a/pkg/clientkit/httpx/httpx.go b/pkg/clientkit/httpx/httpx.go
index 111..222 100644
--- a/pkg/clientkit/httpx/httpx.go
+++ b/pkg/clientkit/httpx/httpx.go
@@ -140,2 +140,3 @@
 keep
+added
diff --git a/worker/test_shims.go b/worker/test_shims.go
new file mode 100644
--- /dev/null
+++ b/worker/test_shims.go
@@ -0,0 +1,3 @@
+package x
+
+func Shim() {}
`;

describe("parseDeadcode", () => {
  test("parses capitalized JSON schema", () => {
    const hits = parseDeadcodeJson([
      {
        Name: "httpx",
        Path: "example.com/httpx",
        Funcs: [
          {
            Name: "TransportError.Error",
            Position: { File: "pkg/clientkit/httpx/httpx.go", Line: 148, Col: 26 },
            Generated: false,
            Marker: false,
          },
        ],
      },
    ]);
    expect(hits).toEqual([
      { file: "pkg/clientkit/httpx/httpx.go", line: 148, name: "TransportError.Error" },
    ]);
  });

  test("parses lowercase JSON keys", () => {
    const hits = parseDeadcodeJson([
      {
        funcs: [{ name: "Shim", position: { file: "worker/test_shims.go", line: 22 } }],
      },
    ]);
    expect(hits).toEqual([{ file: "worker/test_shims.go", line: 22, name: "Shim" }]);
  });

  test("parses text format", () => {
    const hits = parseDeadcodeText(
      "pkg/clientkit/httpx/httpx.go:148:26: unreachable func: TransportError.Error\n" +
        "not a hit\n" +
        "worker/test_shims.go:22:6: unreachable func: Shim\n",
    );
    expect(hits.map(h => h.name)).toEqual(["TransportError.Error", "Shim"]);
    expect(hits[0]).toEqual({
      file: "pkg/clientkit/httpx/httpx.go",
      line: 148,
      name: "TransportError.Error",
    });
  });

  test("drops empty names, empty files, line 0; keeps line 1; ignores non-arrays", () => {
    expect(parseDeadcodeJson({ Funcs: [] })).toEqual([]);
    expect(
      parseDeadcodeJson([
        {
          Funcs: [
            { Name: "A", Position: { File: "a.go", Line: 0 } },
            { Name: "A", Position: { File: "a.go" } },
            { Name: "", Position: { File: "a.go", Line: 1 } },
            { Name: "A", Position: { File: "", Line: 1 } },
            { Name: "Keep", Position: { File: "a.go", Line: 1 } },
          ],
        },
      ]),
    ).toEqual([{ file: "a.go", line: 1, name: "Keep" }]);
    expect(
      parseDeadcodeText("a.go:0:1: unreachable func: Zero\na.go:1:1: unreachable func: \na.go:1:1: unreachable func: One\n"),
    ).toEqual([{ file: "a.go", line: 1, name: "One" }]);
  });
});

describe("diffDeadcode", () => {
  const changed = changedHeadFiles(PATCH);

  test("changedHeadFiles uses +++ paths", () => {
    expect(changed.has("pkg/clientkit/httpx/httpx.go")).toBe(true);
    expect(changed.has("worker/test_shims.go")).toBe(true);
  });

  test("keeps functions new in head on a changed file", () => {
    const base = [
      { file: "pkg/clientkit/httpx/httpx.go", line: 10, name: "AlreadyDead" },
    ];
    const head = [
      { file: "pkg/clientkit/httpx/httpx.go", line: 148, name: "TransportError.Error" },
      { file: "pkg/clientkit/httpx/httpx.go", line: 12, name: "AlreadyDead" },
      { file: "core/never/changed.go", line: 1, name: "Unrelated" },
    ];
    const got = diffDeadcode(base, head, changed);
    expect(got).toEqual([
      { file: "pkg/clientkit/httpx/httpx.go", line: 148, name: "TransportError.Error" },
    ]);
  });

  test("line shift of the same file+name is not new", () => {
    const base = [{ file: "pkg/clientkit/httpx/httpx.go", line: 100, name: "Foo" }];
    const head = [{ file: "pkg/clientkit/httpx/httpx.go", line: 140, name: "Foo" }];
    expect(diffDeadcode(base, head, changed)).toEqual([]);
    expect(hitKey(head[0]!)).toBe(hitKey(base[0]!));
  });

  test("same name in a different file is new", () => {
    const base = [{ file: "old.go", line: 1, name: "Foo" }];
    const head = [{ file: "pkg/clientkit/httpx/httpx.go", line: 2, name: "Foo" }];
    expect(diffDeadcode(base, head, changed)).toHaveLength(1);
  });
});

describe("deadcodeCandidates", () => {
  test("one LOW hygiene candidate per file, evidence is the first signature line", () => {
    const [c] = deadcodeCandidates([
      {
        file: "pkg/clientkit/httpx/httpx.go",
        line: 156,
        name: "TransportError.Unwrap",
        evidence: "func (t TransportError) Unwrap() error {",
      },
      {
        file: "pkg/clientkit/httpx/httpx.go",
        line: 148,
        name: "TransportError.Error",
        evidence: "func (t TransportError) Error() string {\n  return t.msg\n}",
      },
    ]);
    expect(c!.source).toBe("static");
    expect(c!.lane).toBe("static");
    expect(c!.origin).toBe("deadcode");
    expect(c!.severity).toBe("LOW");
    expect(c!.category).toBe("hygiene");
    expect(c!.confidence).toBe("high");
    expect(c!.line).toBe(148);
    expect(c!.title).toBe("Unreachable functions in pkg/clientkit/httpx/httpx.go");
    expect(c!.problem).toContain("TransportError.Error (148)");
    expect(c!.problem).toContain("TransportError.Unwrap (156)");
    expect(c!.evidence).toBe("func (t TransportError) Error() string {");
    expect(c!.id).toBe(
      candidateId("static", "deadcode", "pkg/clientkit/httpx/httpx.go", 148, c!.title),
    );
  });

  test("caps listed names at 15 and notes the remainder", () => {
    const hits = Array.from({ length: 16 }, (_, i) => ({
      file: "pkg/dead.go",
      line: i + 1,
      name: `F${i + 1}`,
      evidence: `func F${i + 1}()`,
    }));
    const [c] = deadcodeCandidates(hits);
    expect(c!.problem).toContain("F15 (15)");
    expect(c!.problem).not.toContain("F16 (16)");
    expect(c!.problem).toContain("+1 more");
    expect(c!.line).toBe(1);
  });

  test("separate files stay separate candidates", () => {
    const cs = deadcodeCandidates([
      { file: "a.go", line: 1, name: "A", evidence: "func A()" },
      { file: "b.go", line: 2, name: "B", evidence: "func B()" },
    ]);
    expect(cs).toHaveLength(2);
  });

  test("exactly 15 names has no remainder note; same-line names sort alphabetically", () => {
    const fifteen = Array.from({ length: 15 }, (_, i) => ({
      file: "pkg/dead.go",
      line: i + 1,
      name: `F${i + 1}`,
      evidence: `func F${i + 1}()`,
    }));
    expect(deadcodeCandidates(fifteen)[0]!.problem).not.toContain("more");

    const [c] = deadcodeCandidates([
      { file: "a.go", line: 5, name: "B", evidence: "func B()" },
      { file: "a.go", line: 5, name: "A", evidence: "func A()" },
      { file: "a.go", line: 1, name: "Z", evidence: "func Z()" },
    ]);
    expect(c!.line).toBe(1);
    expect(c!.problem).toContain("Z (1), A (5), B (5)");
  });
});

describe("locateDeadcodeFile", () => {
  test("keeps paths already under the module; otherwise prefixes the module dir", () => {
    expect(locateDeadcodeFile("mod/a.go", "mod", "/root")).toBe("mod/a.go");
    expect(locateDeadcodeFile("a.go", "mod", "/root")).toBe("mod/a.go");
    expect(locateDeadcodeFile("/root/mod/a.go", "mod", "/root")).toBe("mod/a.go");
    expect(locateDeadcodeFile("mod", "mod", "/root")).toBe("mod");
  });

  test("maps root module files to repository-relative paths", () => {
    expect(locateDeadcodeFile("a.go", ".", "/root")).toBe("a.go");
    expect(locateDeadcodeFile("./pkg/a.go", ".", "/root")).toBe("pkg/a.go");
    expect(locateDeadcodeFile("/root/pkg/a.go", ".", "/root")).toBe("pkg/a.go");
  });
});

describe("candidate mapping", () => {
  test("clip keeps strings up to n and truncates past it", () => {
    expect(clip("abcd", 4)).toBe("abcd");
    expect(clip("abcde", 4)).toBe("abcd");
    expect(clip("ab", 0)).toBe("");
  });

  test("firstLines takes the first n lines and leaves an empty string empty", () => {
    expect(firstLines("", 3)).toBe("");
    expect(firstLines("a", 3)).toBe("a");
    expect(firstLines("a\nb\nc\nd", 3)).toBe("a\nb\nc");
    expect(firstLines("a\nb", 3)).toBe("a\nb");
  });

  test("normalizeRepoPath strips root, backslashes, and a leading ./", () => {
    expect(normalizeRepoPath("/root/pkg/a.go", "/root")).toBe("pkg/a.go");
    expect(normalizeRepoPath("/root", "/root")).toBe("");
    expect(normalizeRepoPath("/root/", "/root")).toBe("");
    expect(normalizeRepoPath("pkg\\a.go")).toBe("pkg/a.go");
    expect(normalizeRepoPath("./pkg/a.go")).toBe("pkg/a.go");
  });
});
