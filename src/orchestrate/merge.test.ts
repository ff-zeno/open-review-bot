import { describe, expect, test } from "bun:test";
import { batchOrchestratorInput, combineDecisions } from "./command.ts";
import { buildOrchestratorInput } from "./input.ts";
import { chunkReport, combineMerges, identityMerge, parseMergeOutput } from "./merge.ts";
import { report } from "./fixture.test-helpers.ts";

describe("consolidate worker id preservation", () => {
  test("accepts a regroup that merges script groups and keeps every id once", () => {
    const r = report();
    const m = parseMergeOutput(r, { groups: [{ members: ["c", "a", "b"], root_cause: "same bug" }, { members: ["s"] }] }, "m");
    expect(m.groups.map(g => g.members)).toEqual([["c", "a", "b"], ["s"]]);
    expect(m.groups[0]?.from).toEqual(["G2", "G1"]);
    expect(m.groups.map(g => g.id)).toEqual(["M1", "M2"]);
  });

  test("accepts splitting a script group", () => {
    const m = parseMergeOutput(report(), { groups: [{ members: ["a"] }, { members: ["b"] }, { members: ["c"] }, { members: ["s"] }] }, null);
    expect(m.groups).toHaveLength(4);
    expect(m.groups[1]?.from).toEqual(["G1"]);
  });

  test("an omitted candidate stays with its script group instead of being lost", () => {
    const m = parseMergeOutput(report(), { groups: [{ members: ["c", "a"], root_cause: "one bug" }] }, null);
    expect(m.groups.map(g => [g.id, g.members, g.from])).toEqual([["M1", ["c", "a"], ["G2", "G1"]], ["M2", ["b"], ["G1"]], ["M3", ["s"], ["G3"]]]);
    expect(parseMergeOutput(report(), { groups: [] }, null).groups.map(g => g.members)).toEqual([["a", "b"], ["c"], ["s"]]);
  });

  test("rejects a duplicated candidate", () => {
    expect(() => parseMergeOutput(report(), { groups: [{ members: ["a", "b", "c"] }, { members: ["c", "s"] }] }, null)).toThrow(/duplicated 1: c/);
  });

  test("rejects an invented id", () => {
    expect(() => parseMergeOutput(report(), { groups: [{ members: ["a", "b", "c", "s", "zz"] }] }, null)).toThrow(/unknown 1: zz/);
  });

  test("rejects empty groups and malformed members", () => {
    expect(() => parseMergeOutput(report(), { groups: [{ members: ["a", "b", "c", "s"] }, { members: [] }] }, null)).toThrow(/empty group/);
    expect(() => parseMergeOutput(report(), { groups: [{ members: "a" }] }, null)).toThrow(/string array/);
    expect(() => parseMergeOutput(report(), { merged: [] }, null)).toThrow(/groups array/);
  });

  test("merged members all reach the orchestrator input", () => {
    const r = report();
    const doc = buildOrchestratorInput(r, identityMerge(r), new Map());
    const ids = doc.items.flatMap(i => i.members.map(m => m.id));
    expect(ids.sort()).toEqual(r.candidates.map(c => c.id).sort());
  });
});

describe("chunked consolidate merge", () => {
  test("chunks keep script groups whole and cover every candidate exactly once", () => {
    const r = report();
    const chunks = chunkReport(r, 2);
    expect(chunks.map(c => c.groups.map(g => g.id))).toEqual([["G1"], ["G2", "G3"]]);
    for (const c of chunks) expect(c.candidates.map(x => x.id).sort()).toEqual(c.groups.flatMap(g => g.members).sort());
    expect(chunks.flatMap(c => c.candidates.map(x => x.id)).sort()).toEqual(r.candidates.map(c => c.id).sort());
    // A group larger than the cap is never split.
    expect(chunkReport(r, 1).map(c => c.groups.map(g => g.id))).toEqual([["G1"], ["G2"], ["G3"]]);
  });

  test("a chunk's output is checked against that chunk alone", () => {
    const [first, second] = chunkReport(report(), 2);
    expect(parseMergeOutput(second!, { groups: [{ members: ["c"] }] }, null).groups.map(g => g.members)).toEqual([["c"], ["s"]]);
    expect(() => parseMergeOutput(first!, { groups: [{ members: ["a", "b", "c"] }] }, null)).toThrow(/unknown 1: c/);
  });

  test("a failing chunk falls back to identity while the others keep their regroup", () => {
    const r = report();
    const [first, second] = chunkReport(r, 2);
    const regrouped = parseMergeOutput(second!, { groups: [{ members: ["s", "c"], root_cause: "one bug" }] }, "m");
    const m = combineMerges(r, [identityMerge(first!), regrouped], "m");
    expect(m.groups.map(g => [g.id, g.members, g.from])).toEqual([["M1", ["a", "b"], ["G1"]], ["M2", ["s", "c"], ["G3", "G2"]]]);
  });

  test("combining parts that lost an id throws", () => {
    const r = report();
    const [first] = chunkReport(r, 2);
    expect(() => combineMerges(r, [identityMerge(first!)], "m")).toThrow(/missing 2: c, s/);
  });
});

describe("orchestrator batching", () => {
  test("every item lands in exactly one batch and refuted items ride with their file", () => {
    const r = report();
    const input = buildOrchestratorInput(r, identityMerge(r), new Map());
    const withRefuted = { ...input, refuted: [{ id: "R1", file: "svc/b.go", line: 1, title: "t", refutation: "no" }] };
    const batches = batchOrchestratorInput(withRefuted, 2);
    expect(batches.map(b => b.items.map(i => i.id))).toEqual([["M1", "M2"], ["M3"]]);
    expect(batches.map(b => b.refuted.map(x => x.id))).toEqual([["R1"], []]);
  });

  test("combined decisions keep every batch's items and interleave walkthroughs", () => {
    const keep = (item: string) => ({ item, priority: "P2" as const, category: "correctness" as const, title: "", body: "", fix: "", agent_prompt: "" });
    const d = combineDecisions([
      { walkthrough: ["a1", "a2"], keep: [keep("M1")], reject: [] },
      { walkthrough: ["b1"], keep: [], reject: [{ item: "M3", reason: "x" }] },
    ]);
    expect(d.walkthrough).toEqual(["a1", "b1", "a2"]);
    expect([d.keep.map(k => k.item), d.reject.map(k => k.item)]).toEqual([["M1"], ["M3"]]);
  });
});
