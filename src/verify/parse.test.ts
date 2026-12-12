import { describe, expect, test } from "bun:test";
import { applySupplyGate, completeVerdicts, counterEvidenceInSupply, expectedIdsFromLabelled, parseVerifierText } from "./parse.ts";
import type { ParsedVerdict } from "./types.ts";

describe("parseVerifierText", () => {
  test("parses a JSON array and keeps counter_evidence on refuted", () => {
    const got = parseVerifierText(
      JSON.stringify([
        { finding_id: "a", verdict: "upheld", reason: "real" },
        { finding_id: "b", verdict: "refuted", reason: "guard", counter_evidence: "f.go:12" },
      ]),
    );
    expect("error" in got).toBe(false);
    if ("error" in got) return;
    expect(got).toEqual([
      { finding_id: "a", verdict: "upheld", reason: "real" },
      { finding_id: "b", verdict: "refuted", reason: "guard", counter_evidence: "f.go:12" },
    ]);
  });

  test("accepts {verdicts}, fenced JSON, and JSONL", () => {
    const rows: ParsedVerdict[] = [{ finding_id: "a", verdict: "inconclusive", reason: "window missing" }];
    const obj = parseVerifierText(JSON.stringify({ verdicts: rows }));
    const fence = parseVerifierText("here\n```json\n" + JSON.stringify(rows) + "\n```\n");
    const jsonl = parseVerifierText('{"finding_id":"a","verdict":"upheld","reason":"ok"}\n{"finding_id":"b","verdict":"refuted","reason":"no"}');
    expect("error" in obj).toBe(false);
    expect("error" in fence).toBe(false);
    expect("error" in jsonl).toBe(false);
    if ("error" in obj || "error" in fence || "error" in jsonl) return;
    expect(obj).toEqual(rows);
    expect(fence).toEqual(rows);
    expect(jsonl).toEqual([
      { finding_id: "a", verdict: "upheld", reason: "ok" },
      { finding_id: "b", verdict: "inconclusive", reason: "no" },
    ]);
  });

  test("refuted without counter_evidence becomes inconclusive", () => {
    const got = parseVerifierText(
      JSON.stringify([{ finding_id: "a", verdict: "refuted", reason: "no crash" }]),
    );
    expect(got).toEqual([
      { finding_id: "a", verdict: "inconclusive", reason: "no crash" },
    ]);
  });

  test("unknown verdict becomes inconclusive; rows without finding_id drop", () => {
    const got = parseVerifierText(
      JSON.stringify([
        { finding_id: "a", verdict: "confirmed", reason: "x" },
        { verdict: "upheld", reason: "no id" },
        { finding_id: "b", verdict: "upheld", reason: "ok" },
      ]),
    );
    expect("error" in got).toBe(false);
    if ("error" in got) return;
    expect(got[0]).toEqual({
      finding_id: "a",
      verdict: "inconclusive",
      reason: 'verification error: invalid verdict "confirmed"',
    });
    expect(got[1]).toEqual({ finding_id: "b", verdict: "upheld", reason: "ok" });
    expect(got.length).toBe(2);
  });

  test("garbage text is a verification error", () => {
    expect(parseVerifierText("not json at all")).toEqual({
      error: "verification error: unparseable output",
    });
    expect(parseVerifierText("")).toEqual({ error: "verification error: unparseable output" });
  });

  test("nested data.verdicts from a yield envelope", () => {
    const got = parseVerifierText(JSON.stringify({ data: { verdicts: [{ finding_id: "a", verdict: "upheld", reason: "r" }] } }));
    expect(got).toEqual([{ finding_id: "a", verdict: "upheld", reason: "r" }]);
  });
});

describe("completeVerdicts", () => {
  test("first duplicate wins; missing expected ids become inconclusive; extras dropped", () => {
    const got = completeVerdicts(
      [
        { finding_id: "a", verdict: "refuted", reason: "first" },
        { finding_id: "a", verdict: "upheld", reason: "second" },
        { finding_id: "ghost", verdict: "upheld", reason: "extra" },
      ],
      ["a", "b"],
    );
    expect(got).toEqual([
      { finding_id: "a", verdict: "refuted", reason: "first" },
      { finding_id: "b", verdict: "inconclusive", reason: "verification error: missing output" },
    ]);
  });
});

describe("expectedIdsFromLabelled", () => {
  test("reads finding_id in labelled order and skips malformed rows", () => {
    expect(expectedIdsFromLabelled([{ finding_id: "a" }, { finding_id: 1 }, { finding_id: "b" }])).toEqual(["a", "b"]);
    expect(() => expectedIdsFromLabelled({})).toThrow(/JSON array/);
  });
});

describe("p_real", () => {
  test("clamps p_real into [0, 1] and accepts probability alias", () => {
    const got = parseVerifierText(
      JSON.stringify([
        { finding_id: "a", verdict: "upheld", reason: "ok", p_real: 1.4 },
        { finding_id: "b", verdict: "refuted", reason: "no", counter_evidence: "f.go:1", probability: "-0.2" },
      ]),
    );
    expect(got).toEqual([
      { finding_id: "a", verdict: "upheld", reason: "ok", p_real: 1 },
      { finding_id: "b", verdict: "refuted", reason: "no", counter_evidence: "f.go:1", p_real: 0 },
    ]);
  });
});

describe("applySupplyGate", () => {
  test("keeps refuted when the numbered line is in the window", () => {
    const rows: ParsedVerdict[] = [
      { finding_id: "a", verdict: "refuted", reason: "guard", counter_evidence: "f.go:12" },
    ];
    const got = applySupplyGate(rows, { a: { code_window: "    12|if err != nil { return }" } });
    expect(got[0]!.verdict).toBe("refuted");
  });

  test("downgrades refuted when the line is not in the supplied text", () => {
    const rows: ParsedVerdict[] = [
      { finding_id: "a", verdict: "refuted", reason: "guess", counter_evidence: "other.go:99" },
    ];
    const got = applySupplyGate(rows, { a: { code_window: "     1|package p" } });
    expect(got[0]!.verdict).toBe("inconclusive");
  });

  test("counterEvidenceInSupply matches related snippets", () => {
    expect(counterEvidenceInSupply("b.go:6", "     1|func A()", "# related b.go:6 Helper\nfunc Helper() {}")).toBe(true);
  });
});
