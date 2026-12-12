import { describe, expect, test } from "bun:test";
import { expandGoHunks, listGoFuncs } from "./goexpand.ts";

describe("listGoFuncs", () => {
  test("CRLF line endings keep line numbers", () => {
    expect(listGoFuncs("package p\r\n\r\nfunc A() {\r\n\tx()\r\n}\r\nfunc B() {}\r\n")).toEqual([
      { start: 3, end: 5 },
      { start: 6, end: 6 },
    ]);
  });

  test("leading whitespace still counts as top level; func literals do not", () => {
    expect(listGoFuncs("  \tfunc A() {\n}\nvar f = func() {\n}\nfunc B() {}\n")).toEqual([
      { start: 1, end: 2 },
      { start: 5, end: 5 },
    ]);
  });

  test("comments, strings, runes and raw strings never close a body", () => {
    const src =
      "// func X() {\n/* func Y() {\n}\n*/\nfunc A() { // }\n\t/* }\n\t} */\n\ts := \"}\\\"}\"\n\tr := '}'\n\tq := '\\''\n\tt := `}\n}`\n}\nfunc B() {}\n";
    expect(listGoFuncs(src)).toEqual([
      { start: 5, end: 13 },
      { start: 14, end: 14 },
    ]);
  });

  test("generic params, receivers and array types in signatures", () => {
    const src = "func F[T any, U comparable](m map[T]U, xs []T) (r []U, err error) {\n\treturn\n}\nfunc (r *T) M(a [2]int) {\n}\n";
    expect(listGoFuncs(src)).toEqual([
      { start: 1, end: 3 },
      { start: 4, end: 5 },
    ]);
  });

  test("multi-line signature with comment containing ') {'", () => {
    const src = "func F(a, b int) (\n\tx int, // ) {\n\ty int,\n) {\n\treturn\n}\nfunc G() {}\n";
    expect(listGoFuncs(src)).toEqual([
      { start: 1, end: 6 },
      { start: 7, end: 7 },
    ]);
  });

  test("raw string with newline in signature advances lines", () => {
    expect(listGoFuncs("func A(a `x\ny`) {\n}\nfunc B() {}\n")).toEqual([
      { start: 1, end: 3 },
      { start: 4, end: 4 },
    ]);
  });

  test("unterminated body runs to EOF; bodiless func and unclosed comment yield nothing", () => {
    expect(listGoFuncs("func A() {\n\tif x {\n")).toEqual([{ start: 1, end: 3 }]);
    expect(listGoFuncs("func A()\n")).toEqual([]);
    expect(listGoFuncs("/* never closed\nfunc A() {}\n")).toEqual([]);
  });

  test("func after semicolon on same line is not top level", () => {
    expect(listGoFuncs("func A() {}; func B() {}\nfunc C() {}\n")).toEqual([
      { start: 1, end: 1 },
      { start: 2, end: 2 },
    ]);
  });
});

const SRC = ["package p", "", "func A() {", "\ta := 1", "\tb := 2", "\tc := 3", "\treturn", "}", "", "func B() {", "\tx()", "}", ""].join("\n");
const A_BODY = " func A() {\n \ta := 1\n-\tb := 1\n+\tb := 2\n \tc := 3\n \treturn\n }\n";

describe("expandGoHunks", () => {
  test("hunk inside a func expands to the whole func body", () => {
    const core = "@@ -4,3 +4,3 @@\n \ta := 1\n-\tb := 1\n+\tb := 2\n \tc := 3\n";
    expect(expandGoHunks([core], SRC)).toEqual([
      { text: `@@ -3,6 +3,6 @@\n${A_BODY}`, expanded: true, cores: [core], range: [3, 8], order: 0 },
    ]);
  });

  test("mixed groups keep input order; outside hunks stay single", () => {
    const b = "@@ -11,1 +11,1 @@\n-\ty()\n+\tx()\n";
    const pkg = "@@ -1,1 +1,1 @@\n-package q\n+package p\n";
    const a = "@@ -5,1 +5,1 @@\n-\tb := 1\n+\tb := 2\n";
    expect(expandGoHunks([b, pkg, a], SRC)).toEqual([
      { text: "@@ -10,3 +10,3 @@\n func B() {\n-\ty()\n+\tx()\n }\n", expanded: true, cores: [b], range: [10, 12], order: 0 },
      { text: pkg, expanded: false, cores: [pkg], range: [1, 1], order: 1 },
      { text: `@@ -3,6 +3,6 @@\n${A_BODY}`, expanded: true, cores: [a], range: [3, 8], order: 2 },
    ]);
  });

  test("two hunks in one func merge into one group ordered by first member", () => {
    const h1 = "@@ -4,1 +4,1 @@\n-\ta := 0\n+\ta := 1\n";
    const h2 = "@@ -6,1 +6,1 @@\n-\tc := 0\n+\tc := 3\n";
    expect(expandGoHunks([h1, h2], SRC)).toEqual([
      {
        text: "@@ -3,6 +3,6 @@\n func A() {\n-\ta := 0\n+\ta := 1\n \tb := 2\n-\tc := 0\n+\tc := 3\n \treturn\n }\n",
        expanded: true,
        cores: [h1, h2],
        range: [3, 8],
        order: 0,
      },
    ]);
  });

  test("pure deletion hunk anchors on its new start", () => {
    const core = "@@ -7,2 +7,1 @@\n \treturn\n-\tdead()\n";
    expect(expandGoHunks([core], SRC)[0]!.text).toBe(
      "@@ -3,7 +3,6 @@\n func A() {\n \ta := 1\n \tb := 2\n \tc := 3\n \treturn\n-\tdead()\n }\n",
    );
  });

  test("deletion right after the closing brace is kept as trailing", () => {
    const core = "@@ -8,2 +8,1 @@\n }\n-// gone\n";
    expect(expandGoHunks([core], SRC)[0]!.text).toBe(
      "@@ -3,7 +3,6 @@\n func A() {\n \ta := 1\n \tb := 2\n \tc := 3\n \treturn\n }\n-// gone\n",
    );
  });

  test("insertion shifts old start for the expanded header", () => {
    const core = "@@ -9,1 +11,1 @@\n-\ty()\n+\tx()\n";
    expect(expandGoHunks([core], SRC)[0]!.text).toBe("@@ -8,3 +10,3 @@\n func B() {\n-\ty()\n+\tx()\n }\n");
  });

  test("added lines count only on the new side", () => {
    const core = "@@ -4,1 +4,2 @@\n \ta := 1\n+\tb := 2\n";
    expect(expandGoHunks([core], SRC)[0]!.text).toBe(
      "@@ -3,5 +3,6 @@\n func A() {\n \ta := 1\n+\tb := 2\n \tc := 3\n \treturn\n }\n",
    );
  });

  test("func start inside the hunk after a deletion maps to the deleted old line", () => {
    const core = "@@ -2,5 +2,4 @@\n \n-// old\n func A() {\n \ta := 1\n-\tb := 1\n+\tb := 2\n";
    expect(expandGoHunks([core], SRC)[0]!.text).toBe(
      "@@ -3,7 +3,6 @@\n-// old\n func A() {\n \ta := 1\n-\tb := 1\n+\tb := 2\n \tc := 3\n \treturn\n }\n",
    );
  });

  test("func start inside the hunk after context lines maps through them", () => {
    const core = "@@ -1,4 +1,4 @@\n package p\n \n func A() {\n-\ta := 0\n+\ta := 1\n";
    expect(expandGoHunks([core], SRC)[0]!.text).toBe(
      "@@ -3,6 +3,6 @@\n func A() {\n-\ta := 0\n+\ta := 1\n \tb := 2\n \tc := 3\n \treturn\n }\n",
    );
  });

  test("hunk already covering the whole func stays unexpanded", () => {
    const core = "@@ -10,3 +10,3 @@\n func B() {\n-\ty()\n+\tx()\n }\n";
    expect(expandGoHunks([core], SRC)).toEqual([{ text: core, expanded: false, cores: [core], range: [10, 12], order: 0 }]);
  });

  test("hunk whose additions span two funcs or touch top level stays single", () => {
    const span = "@@ -7,5 +7,5 @@\n-\tret\n+\treturn\n }\n \n func B() {\n-\ty()\n+\tx()\n";
    const top = "@@ -2,1 +2,1 @@\n-x\n+\n";
    const mixed = "@@ -1,4 +1,4 @@\n-package q\n+package p\n \n func A() {\n-\ta\n+\ta := 1\n";
    expect(expandGoHunks([span, top, mixed], SRC).map(g => [g.expanded, g.order])).toEqual([
      [false, 0],
      [false, 1],
      [false, 2],
    ]);
  });

  test("no funcs or malformed hunk returns everything unexpanded with ranges", () => {
    const [h0, h1, h2] = ["@@ -3 +4 @@\n-a\n+b\n", "@@ -3,0 +5,0 @@\n", "@@ -1,2 +6,3 @@\n x\n+y\n+z\n"] as const;
    expect(expandGoHunks([h0, h1, h2], "package p\n")).toEqual([
      { text: h0, expanded: false, cores: [h0], range: [4, 4], order: 0 },
      { text: h1, expanded: false, cores: [h1], range: [5, 5], order: 1 },
      { text: h2, expanded: false, cores: [h2], range: [6, 8], order: 2 },
    ]);
    const bad = "not a hunk";
    expect(expandGoHunks(["@@ -5,1 +5,1 @@\n-\tb := 1\n+\tb := 2\n", bad], SRC)).toEqual([
      { text: "@@ -5,1 +5,1 @@\n-\tb := 1\n+\tb := 2\n", expanded: false, cores: ["@@ -5,1 +5,1 @@\n-\tb := 1\n+\tb := 2\n"], range: [5, 5], order: 0 },
      { text: bad, expanded: false, cores: [bad], range: null, order: 1 },
    ]);
  });

  test("no-newline markers and junk lines are ignored when rendering", () => {
    const core = "@@ -5 +5 @@\n-\tb := 1\n\\ No newline at end of file\n+\tb := 2\n?junk\n";
    expect(expandGoHunks([core], SRC)[0]!.text).toBe(`@@ -3,6 +3,6 @@\n${A_BODY}`);
  });
});

describe("listGoFuncs edge lexing", () => {
  const cases: [string, string, { start: number; end: number }[]][] = [
    ["func preceded by a non-blank char is not top level", ";func A() {}\nx\n;func B() {}\nfunc C() {}\n", [{ start: 4, end: 4 }]],
    ["empty line comment keeps its newline", "//\nfunc A() {}\n", [{ start: 2, end: 2 }]],
    ["empty block comment", "/**/\nfunc A() {}\n", [{ start: 2, end: 2 }]],
    ["'/*/' does not close the comment", "/*/\nfunc X() {\n}\n*/\nfunc A() {}\n", [{ start: 5, end: 5 }]],
    ["comment closing then '/*' starts another comment", "/* x *//* y\nfunc A() {}\n*/\n", []],
    ["lone '*' or '/' inside a block comment", "/* a/b*c\nfunc X() {}\n*/\nfunc A() {}\n", [{ start: 4, end: 4 }]],
    ["signature without a body at EOF", "func A() x", []],
    ["'(' inside a string in the signature", 'func F(a [len("(")]int) {\n}\nfunc G() {}\n', [{ start: 1, end: 2 }, { start: 3, end: 3 }]],
    ["'(' inside a rune in the signature", "func F(a [len(string('('))]int) {\n}\nfunc G() {}\n", [{ start: 1, end: 2 }, { start: 3, end: 3 }]],
    ["stray ')' is tolerated", "func A()) {\n}\nfunc B() {}\n", [{ start: 1, end: 2 }, { start: 3, end: 3 }]],
    ["stray ']' is tolerated", "func A]() {\n}\nfunc B() {}\n", [{ start: 1, end: 2 }, { start: 3, end: 3 }]],
    ["interface constraint braces in type params", "func F[T interface{ M() }](x T) {\n\treturn\n}\nfunc G() {}\n", [{ start: 1, end: 3 }, { start: 4, end: 4 }]],
    ["empty line comment in body", "func A() {\n\t//\n}\n", [{ start: 1, end: 3 }]],
    ["pointer stars are not comments", "func A(q []*int) {\n\t_ = *q[0]\n}\nfunc B() {}\n", [{ start: 1, end: 3 }, { start: 4, end: 4 }]],
    ["block comments in body (empty, '/', '*', braces, tabs)", "func A() {\n\t/**/\n\t/* a/b*c\n\t} */\n\t/*\tx\n\t*/\n}\nfunc B() {}\n", [{ start: 1, end: 7 }, { start: 8, end: 8 }]],
    ["'/' right after a body comment is not a line comment", "func A() {\n\t/* a *//}\n}\nfunc B() {}\n", [{ start: 1, end: 2 }, { start: 4, end: 4 }]],
    ["escaped backslash ends before closing quote", 'func A() { s := "\\\\" }\nfunc B() {}\n', [{ start: 1, end: 1 }, { start: 2, end: 2 }]],
    ["brace right after a closing quote", 'func A() { _ = "a"}\nfunc B() {}\n', [{ start: 1, end: 1 }, { start: 2, end: 2 }]],
    ["unterminated string stops at newline", 'func A() {\n\ts := "oops\n}\nfunc B() {}\n', [{ start: 1, end: 3 }, { start: 4, end: 4 }]],
    ["unterminated string at EOF", 'func A() {\n\ts := "x', [{ start: 1, end: 2 }]],
    ["comment with brace right after func keyword", "func/*{*/ A() {\n}\nfunc B() {}\n", [{ start: 1, end: 2 }, { start: 3, end: 3 }]],
  ];
  for (const [name, src, want] of cases) test(name, () => expect(listGoFuncs(src)).toEqual(want));

  test("non-identifier chars bordering identifier classes end the func keyword", () => {
    for (const s of ["@() {}", "[T any]() {}", "`x`() {}", "{}", "/* { */ A() {}", ":() {}"]) {
      expect(listGoFuncs(`func${s}\nfunc B() {}\n`)).toEqual([{ start: 1, end: 1 }, { start: 2, end: 2 }]);
    }
  });
});

describe("expandGoHunks coverage and header mapping", () => {
  const S3 = "func A() {\n\tx()\n}\n";

  test("whole-func hunk at file start stays unexpanded", () => {
    const h = "@@ -1,3 +1,3 @@\n func A() {\n-\ty()\n+\tx()\n }\n";
    expect(expandGoHunks([h], S3)[0]!.expanded).toBe(false);
  });

  test("count-less headers cover one line each", () => {
    const h1 = "@@ -1 +1 @@\n-func A0() {\n+func A() {\n";
    const h2 = "@@ -2 +2 @@\n-\ty()\n+\tx()\n";
    expect(expandGoHunks([h1, h2], S3)).toEqual([
      { text: "@@ -1,3 +1,3 @@\n-func A0() {\n+func A() {\n-\ty()\n+\tx()\n }\n", expanded: true, cores: [h1, h2], range: [1, 3], order: 0 },
    ]);
    const one = "@@ -1 +1 @@\n-func A() { }\n+func A() {}\n";
    expect(expandGoHunks([one], "func A() {}\n")[0]!.expanded).toBe(false);
  });

  test("signature-line change expands with '+' on the func line", () => {
    expect(expandGoHunks(["@@ -3,1 +3,1 @@\n-func A0() {\n+func A() {\n"], SRC)[0]!.text).toBe(
      "@@ -3,6 +3,6 @@\n-func A0() {\n+func A() {\n \ta := 1\n \tb := 2\n \tc := 3\n \treturn\n }\n",
    );
  });

  test("hunk missing only the closing line still expands", () => {
    expect(expandGoHunks(["@@ -10,2 +10,2 @@\n func B() {\n-\ty()\n+\tx()\n"], SRC)[0]!.expanded).toBe(true);
  });

  test("change on the closing line is marked added", () => {
    expect(expandGoHunks(["@@ -8,1 +8,1 @@\n-} // x\n+}\n"], SRC)[0]!.text).toBe(
      "@@ -3,6 +3,6 @@\n func A() {\n \ta := 1\n \tb := 2\n \tc := 3\n \treturn\n-} // x\n+}\n",
    );
  });

  test("hunk starting on the func line with an insertion", () => {
    expect(expandGoHunks(["@@ -3,1 +3,2 @@\n func A() {\n+\ta := 1\n"], SRC)[0]!.text).toBe(
      "@@ -3,5 +3,6 @@\n func A() {\n+\ta := 1\n \tb := 2\n \tc := 3\n \treturn\n }\n",
    );
  });

  test("zero-count deletion at the func line", () => {
    expect(expandGoHunks(["@@ -3,2 +3,0 @@\n-// a\n-// b\n"], SRC)[0]!.text).toBe(
      "@@ -3,8 +3,6 @@\n-// a\n-// b\n func A() {\n \ta := 1\n \tb := 2\n \tc := 3\n \treturn\n }\n",
    );
  });

  test("hunk ending on the func line maps the old start through it", () => {
    expect(expandGoHunks(["@@ -2,2 +2,2 @@\n \n-func A0() {\n+func A() {\n"], SRC)[0]!.text).toBe(
      "@@ -3,6 +3,6 @@\n-func A0() {\n+func A() {\n \ta := 1\n \tb := 2\n \tc := 3\n \treturn\n }\n",
    );
  });
});

describe("listGoFuncs comment/raw-string boundaries", () => {
  test("empty line comment followed by more body lines", () => {
    expect(listGoFuncs("func A() {\n\t//\n\tx()\n}\n")).toEqual([{ start: 1, end: 4 }]);
  });
  test("'/**/' closes immediately in a body", () => {
    expect(listGoFuncs("func A() {\n\t/**/ }\nfunc B() {}\n")).toEqual([{ start: 1, end: 2 }, { start: 3, end: 3 }]);
  });
  test("'/*/' in a body does not close the comment", () => {
    expect(listGoFuncs("func A() {\n\t/*/ } */\n}\nfunc B() {}\n")).toEqual([{ start: 1, end: 3 }, { start: 4, end: 4 }]);
  });
  test("'(' inside a raw string in the signature", () => {
    expect(listGoFuncs("func F(a [len(`(`)]int) {\n}\nfunc G() {}\n")).toEqual([{ start: 1, end: 2 }, { start: 3, end: 3 }]);
  });
});
