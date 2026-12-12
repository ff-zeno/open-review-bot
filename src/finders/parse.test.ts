import { describe, expect, test } from "bun:test";
import { parseFinderText } from "./parse.ts";
import { MAX_FINDINGS_PER_PASS } from "./types.ts";

const finding = (over: Record<string, unknown> = {}) => ({
  severity: "HIGH",
  category: "correctness",
  confidence: "high",
  file: "pkg/a.go",
  line: 12,
  title: "nil deref",
  problem: "x is nil",
  evidence: "x.Foo()",
  fix: "guard x",
  agent_prompt: "guard x in Foo",
  ...over,
});

describe("parseFinderText", () => {
  test("parses a LaneResult object and keeps evidence", () => {
    const got = parseFinderText(
      JSON.stringify({
        lane: "correctness",
        model: "m",
        approve: false,
        findings: [finding()],
      }),
      "correctness",
      "m",
    );
    expect("error" in got).toBe(false);
    if ("error" in got) return;
    expect(got.result.findings).toHaveLength(1);
    expect(got.result.findings[0]!.evidence).toBe("x.Foo()");
    expect(got.result.approve).toBe(false);
  });

  test("accepts a findings array, fenced JSON, and {result} envelope", () => {
    const rows = [finding({ title: "a" })];
    const arr = parseFinderText(JSON.stringify(rows), "correctness", "m");
    const fence = parseFinderText("note\n```json\n" + JSON.stringify({ findings: rows }) + "\n```\n", "correctness", "m");
    const env = parseFinderText(JSON.stringify({ result: { findings: rows } }), "correctness", "m");
    expect("error" in arr).toBe(false);
    expect("error" in fence).toBe(false);
    expect("error" in env).toBe(false);
    if ("error" in arr || "error" in fence || "error" in env) return;
    expect(arr.result.findings[0]!.title).toBe("a");
    expect(fence.result.findings[0]!.title).toBe("a");
    expect(env.result.findings[0]!.title).toBe("a");
  });

  test("sql-data missing category becomes data; unknown severity drops", () => {
    const got = parseFinderText(
      JSON.stringify([
        finding({ severity: "NOPE", file: "a.go" }),
        finding({ severity: "LOW", category: undefined, file: "b.go", title: "null scan" }),
      ]),
      "sql-data",
      "m",
    );
    expect("error" in got).toBe(false);
    if ("error" in got) return;
    expect(got.dropped).toBe(1);
    expect(got.result.findings).toEqual([
      expect.objectContaining({ file: "b.go", category: "data", severity: "LOW" }),
    ]);
  });

  test("clips over-length fields and caps at 12 most severe", () => {
    const rows = [];
    for (let i = 0; i < 15; i++) {
      rows.push(
        finding({
          severity: i < 3 ? "NIT" : "HIGH",
          title: `t${i}`,
          file: `f${i}.go`,
          problem: "p".repeat(900),
        }),
      );
    }
    const got = parseFinderText(JSON.stringify({ findings: rows }), "correctness", "m");
    expect("error" in got).toBe(false);
    if ("error" in got) return;
    expect(got.result.findings).toHaveLength(MAX_FINDINGS_PER_PASS);
    expect(got.result.findings.every(f => f.severity === "HIGH")).toBe(true);
    expect(got.result.findings[0]!.problem.length).toBe(800);
    expect(got.clipped).toBeGreaterThan(0);
    expect(got.dropped).toBe(3);
  });

  test("empty findings approve; garbage text is an error; line 0 becomes null", () => {
    const empty = parseFinderText(JSON.stringify({ findings: [] }), "hygiene", "m");
    expect("error" in empty).toBe(false);
    if ("error" in empty) return;
    expect(empty.result.approve).toBe(true);

    expect(parseFinderText("not json", "hygiene", "m")).toEqual({ error: "finder error: unparseable output" });

    const line = parseFinderText(JSON.stringify([finding({ line: 0, title: "z" })]), "hygiene", "m");
    expect("error" in line).toBe(false);
    if ("error" in line) return;
    expect(line.result.findings[0]!.line).toBeNull();
  });

  test("drops rows without a file", () => {
    const got = parseFinderText(JSON.stringify([finding({ file: "  " }), finding({ file: "ok.go" })]), "tests", "m");
    expect("error" in got).toBe(false);
    if ("error" in got) return;
    expect(got.dropped).toBe(1);
    expect(got.result.findings.map(f => f.file)).toEqual(["ok.go"]);
  });

  // E2: Grok, Flash, and Luna quoted Go diff lines with literal tabs, or closed the object twice; 7 passes were lost.
  test("recovers raw tabs and newlines inside strings and ignores trailing brackets", () => {
    const evidence = "+\t\tif r.Code == 0 {\n+\t\t\treturn";
    const raw = JSON.stringify({ findings: [finding({ title: "tabbed", evidence: "EVIDENCE" })] }).replace(
      "EVIDENCE",
      evidence,
    );
    for (const text of [raw, "```json\n" + raw + "\n```", raw + "]}"]) {
      const got = parseFinderText(text, "correctness", "m");
      expect("error" in got).toBe(false);
      if ("error" in got) return;
      expect(got.result.findings.map(f => [f.title, f.evidence])).toEqual([["tabbed", evidence]]);
    }
    expect(parseFinderText('{"findings": [{"file": "a.go"', "correctness", "m")).toEqual({
      error: "finder error: unparseable output",
    });
  });
});
