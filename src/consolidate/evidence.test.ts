import { describe, expect, test } from "bun:test";
import type { Candidate } from "../lib/types.ts";
import { checkEvidence } from "./evidence.ts";

function cand(over: Partial<Candidate> = {}): Candidate {
  return {
    severity: "MEDIUM",
    category: "correctness",
    confidence: "high",
    file: "f.go",
    line: 10,
    title: "t",
    problem: "p",
    evidence: "target",
    fix: "f",
    agent_prompt: "a",
    id: "aaaaaaaaaaaa",
    source: "lane",
    lane: "correctness",
    origin: "m",
    ...over,
  };
}

const FILE = ["package f", "func A() {", "  foo()", "  bar()", "  target", "  baz()", "}", ""].join("\n");
// 1-based: 1 package, 2 func, 3 foo, 4 bar, 5 target, 6 baz, 7 }

describe("checkEvidence", () => {
  test("ok when the quote is on the cited line", () => {
    expect(checkEvidence(cand({ line: 5, evidence: "target" }), FILE)).toEqual({
      check: "ok",
      line: 5,
      evidence: "  target",
    });
  });

  test("ok at ±3 of the cited line, moved at ±4; line is the real hit", () => {
    expect(checkEvidence(cand({ line: 8, evidence: "target" }), FILE)).toEqual({
      check: "ok",
      line: 5,
      evidence: "  target",
    });
    expect(checkEvidence(cand({ line: 2, evidence: "target" }), FILE)).toEqual({
      check: "ok",
      line: 5,
      evidence: "  target",
    });
    expect(checkEvidence(cand({ line: 9, evidence: "target" }), FILE)).toEqual({
      check: "moved",
      line: 5,
      evidence: "  target",
    });
    expect(checkEvidence(cand({ line: 1, evidence: "target" }), FILE)).toEqual({
      check: "moved",
      line: 5,
      evidence: "  target",
    });
  });

  test("matches after per-line whitespace normalisation and rewrites the real line", () => {
    const file = "func A() {\n\t  target   line  \n}\n";
    expect(checkEvidence(cand({ line: 2, evidence: " target line " }), file)).toEqual({
      check: "ok",
      line: 2,
      evidence: "\t  target   line  ",
    });
  });

  test("multi-line quotes match consecutive lines", () => {
    const file = "a\nfoo()\nbar()\nbaz()\n";
    const ev = "foo()\nbar()";
    expect(checkEvidence(cand({ line: 2, evidence: ev }), file)).toEqual({
      check: "ok",
      line: 2,
      evidence: "foo()\nbar()",
    });
    expect(checkEvidence(cand({ line: 10, evidence: ev }), file)).toEqual({
      check: "moved",
      line: 2,
      evidence: "foo()\nbar()",
    });
    expect(checkEvidence(cand({ line: 2, evidence: "foo()\nbaz()" }), file)).toEqual({
      check: "failed",
      line: 2,
    });
  });

  test("partial-line quotes match as a substring and rewrite the real line", () => {
    const file = 'return "IsFiltered = 0 AND ConnectionType NOT IN (3, 4)"\n';
    expect(
      checkEvidence(cand({ line: 1, evidence: "ConnectionType NOT IN (3, 4)" }), file),
    ).toEqual({
      check: "ok",
      line: 1,
      evidence: 'return "IsFiltered = 0 AND ConnectionType NOT IN (3, 4)"',
    });
  });

  test("moved uses the nearest occurrence", () => {
    const file = "target\nmid\nmid\nmid\ntarget\n";
    expect(checkEvidence(cand({ line: 4, evidence: "target" }), file)).toEqual({
      check: "ok",
      line: 5,
      evidence: "target",
    });
    expect(checkEvidence(cand({ line: 20, evidence: "target" }), file)).toEqual({
      check: "moved",
      line: 5,
      evidence: "target",
    });
  });

  test("failed when the quote is not in the file", () => {
    expect(checkEvidence(cand({ evidence: "nope" }), FILE)).toEqual({ check: "failed", line: 10 });
  });

  test("failed when the file is missing and evidence is nonempty", () => {
    expect(checkEvidence(cand({ evidence: "target" }), null)).toEqual({ check: "failed", line: 10 });
  });

  test("absent when evidence is empty, including missing files", () => {
    expect(checkEvidence(cand({ evidence: "" }), FILE)).toEqual({ check: "absent", line: 10 });
    expect(checkEvidence(cand({ evidence: "  \n  " }), FILE)).toEqual({ check: "absent", line: 10 });
    expect(checkEvidence(cand({ evidence: "" }), null)).toEqual({ check: "absent", line: 10 });
  });

  test("null cited line is moved to the first hit, not ok", () => {
    expect(checkEvidence(cand({ line: null, evidence: "target" }), FILE)).toEqual({
      check: "moved",
      line: 5,
      evidence: "  target",
    });
  });

  test("trailing blank lines in the quote are ignored", () => {
    expect(checkEvidence(cand({ line: 5, evidence: "target\n" }), FILE)).toEqual({
      check: "ok",
      line: 5,
      evidence: "  target",
    });
  });

  test("a blank line inside the quote matches the same span; wrap-insensitive search recovers a missing blank", () => {
    const file = "foo()\n\nbar()\n";
    expect(checkEvidence(cand({ line: 1, evidence: "foo()\n\nbar()" }), file)).toEqual({
      check: "ok",
      line: 1,
      evidence: "foo()\n\nbar()",
    });
    expect(checkEvidence(cand({ line: 1, evidence: "foo()\n\nbar()" }), "foo()\nbar()\n")).toEqual({
      check: "ok",
      line: 1,
      evidence: "foo()\nbar()",
    });
  });

  test("a quote sitting on the last file line still matches", () => {
    expect(checkEvidence(cand({ line: 1, evidence: "only" }), "only")).toEqual({
      check: "ok",
      line: 1,
      evidence: "only",
    });
  });

  test("equal distance prefers the earlier occurrence", () => {
    const file = "target\nmid\nmid\nmid\nmid\nmid\nmid\nmid\ntarget\n";
    expect(checkEvidence(cand({ line: 5, evidence: "target" }), file)).toEqual({
      check: "moved",
      line: 1,
      evidence: "target",
    });
  });

  test("CRLF files match the same as LF", () => {
    expect(checkEvidence(cand({ line: 5, evidence: "target" }), FILE.replaceAll("\n", "\r\n"))).toEqual({
      check: "ok",
      line: 5,
      evidence: "  target",
    });
  });

  test("YAML/JSON quoting differences still match and rewrite the real text", () => {
    const file = '          - "Wifi"\n          - "Dialup"\n';
    expect(
      checkEvidence(cand({ line: 1, evidence: "+          - 'Wifi'\n+          - 'Dialup'" }), file),
    ).toEqual({
      check: "ok",
      line: 1,
      evidence: '          - "Wifi"\n          - "Dialup"',
    });
  });

  test("line-wrapped quotes match the original span", () => {
    const file = "foo(\n  bar,\n  baz,\n)\n";
    expect(checkEvidence(cand({ line: 1, evidence: "foo( bar, baz, )" }), file)).toEqual({
      check: "ok",
      line: 1,
      evidence: "foo(\n  bar,\n  baz,\n)",
    });
  });

  test("a fabricated quote does not match", () => {
    expect(checkEvidence(cand({ line: 5, evidence: "invented_token_xyz" }), FILE)).toEqual({
      check: "failed",
      line: 5,
    });
  });

  test("mixed unified-diff quotes match the added lines at head", () => {
    const file = "          - Wired\n          - Known Proxy\n          - Hosting Provider\n";
    const ev = "-          - Wifi\n-          - Dialup\n-          - Satellite\n+          - Known Proxy";
    expect(checkEvidence(cand({ line: 2, evidence: ev }), file)).toEqual({
      check: "ok",
      line: 2,
      evidence: "          - Known Proxy",
    });
  });

  test("comma-concatenated diff lines still match", () => {
    const file = "func live() {\n\tcase Unavailable:\n}\n";
    const ev = "+func live() {,+\tcase Unavailable:";
    expect(checkEvidence(cand({ line: 1, evidence: ev }), file)).toEqual({
      check: "ok",
      line: 1,
      evidence: "func live() {\n\tcase Unavailable:",
    });
  });
});
