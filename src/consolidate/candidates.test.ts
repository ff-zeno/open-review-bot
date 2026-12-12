import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { LaneFinding, LaneResult } from "../lib/types.ts";
import { candidateId, fromLaneResult } from "./candidates.ts";

function finding(over: Partial<LaneFinding> = {}): LaneFinding {
  return {
    severity: "MEDIUM",
    category: "correctness",
    confidence: "high",
    file: "pkg/a.go",
    line: 10,
    title: "Null check missing",
    problem: "p",
    evidence: "e",
    fix: "f",
    agent_prompt: "a",
    ...over,
  };
}

describe("candidateId", () => {
  test("is first 12 hex of sha1(source, origin, file, line, title)", () => {
    const id = candidateId("lane", "xai/grok", "pkg/a.go", 10, "Null check missing");
    const expected = createHash("sha1")
      .update(`lane\0xai/grok\0pkg/a.go\0${10}\0Null check missing`)
      .digest("hex")
      .slice(0, 12);
    expect(id).toBe(expected);
    expect(id).toMatch(/^[0-9a-f]{12}$/);
  });

  test("null line hashes as empty string, not the word null", () => {
    const a = candidateId("lane", "m", "f", null, "t");
    const b = createHash("sha1").update("lane\0m\0f\0\0t").digest("hex").slice(0, 12);
    const c = createHash("sha1").update("lane\0m\0f\0null\0t").digest("hex").slice(0, 12);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe("fromLaneResult", () => {
  test("sets source lane, origin from model, lane id, and contract id", () => {
    const r: LaneResult = {
      lane: "correctness#2",
      model: "xai-oauth/grok-4.6",
      approve: false,
      findings: [finding({ file: "pkg/a.go", line: 10, title: "Null check missing" })],
    };
    const cs = fromLaneResult(r, "correctness#2");
    expect(cs).toHaveLength(1);
    const c = cs[0]!;
    expect(c.source).toBe("lane");
    expect(c.lane).toBe("correctness#2");
    expect(c.origin).toBe("xai-oauth/grok-4.6");
    expect(c.id).toBe(candidateId("lane", r.model, "pkg/a.go", 10, "Null check missing"));
    expect(c.title).toBe("Null check missing");
  });

  test("returns one candidate per finding, empty when none", () => {
    const r: LaneResult = { lane: "docs-kb", model: "m", approve: true, findings: [] };
    expect(fromLaneResult(r, "docs-kb")).toEqual([]);
    const two: LaneResult = {
      lane: "runtime",
      model: "m",
      approve: false,
      findings: [finding({ title: "A" }), finding({ title: "B", line: 20 })],
    };
    expect(fromLaneResult(two, "runtime").map(c => c.title)).toEqual(["A", "B"]);
  });

  test("strips a leading ./ and a leading tree/ so file and id are repo-relative", () => {
    const r: LaneResult = {
      lane: "tests",
      model: "m",
      approve: false,
      findings: [
        finding({ file: "tree/pkg/a.go" }),
        finding({ file: "./pkg/b.go", title: "B" }),
        finding({ file: "./tree/pkg/c.go", title: "C" }),
      ],
    };
    const cs = fromLaneResult(r, "tests");
    expect(cs.map(c => c.file)).toEqual(["pkg/a.go", "pkg/b.go", "pkg/c.go"]);
    expect(cs[0]!.id).toBe(candidateId("lane", "m", "pkg/a.go", 10, "Null check missing"));
  });
});
