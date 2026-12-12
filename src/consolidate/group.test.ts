import { describe, expect, test } from "bun:test";
import type { Candidate } from "../lib/types.ts";
import { groupCandidates, type LocatedCandidate } from "./group.ts";

function cand(over: Partial<Candidate> & Pick<Candidate, "id">): Candidate {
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
    source: "lane",
    lane: "correctness",
    origin: "model-a",
    ...over,
  };
}

function loc(
  over: Partial<Candidate> & Pick<Candidate, "id">,
  extra: { evidence?: LocatedCandidate["evidence"]; line?: number | null } = {},
): LocatedCandidate {
  const c = cand(over);
  return {
    candidate: c,
    evidence: extra.evidence ?? "ok",
    line: extra.line === undefined ? c.line : extra.line,
  };
}

describe("groupCandidates", () => {
  test("same bug from two lanes is one group with agreement 2", () => {
    const groups = groupCandidates(
      [
        loc({ id: "111111111111", lane: "correctness", origin: "m1", line: 10, title: "NULL ConnectionType excluded" }),
        loc({
          id: "222222222222",
          lane: "correctness#2",
          origin: "m2",
          line: 12,
          title: "NULL ConnectionType treated as excluded",
        }),
      ],
      {},
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.members).toHaveLength(2);
    expect(groups[0]!.agreement).toBe(2);
    expect(groups[0]!.lanes).toEqual(["correctness", "correctness#2"]);
  });

  test("two nearby bugs with different categories and titles stay two groups", () => {
    const groups = groupCandidates(
      [
        loc({ id: "aaaaaaaaaaaa", line: 10, title: "SQL null predicate", category: "correctness" }),
        loc({ id: "bbbbbbbbbbbb", line: 12, title: "Missing mutex around map", category: "runtime", lane: "runtime" }),
      ],
      {},
    );
    expect(groups).toHaveLength(2);
  });

  test("same category groups at line distance 8 and splits at 9", () => {
    const together = groupCandidates(
      [loc({ id: "aaaaaaaaaaaa", line: 10 }), loc({ id: "bbbbbbbbbbbb", line: 18, origin: "m2" })],
      {},
    );
    expect(together).toHaveLength(1);
    const split = groupCandidates(
      [loc({ id: "aaaaaaaaaaaa", line: 10 }), loc({ id: "bbbbbbbbbbbb", line: 19, origin: "m2" })],
      {},
    );
    expect(split).toHaveLength(2);
  });

  test("different-category titles group at Jaccard 0.25 and split below", () => {
    // {alpha,beta,gamma,delta} ∩ {alpha} = 1/4 = 0.25
    const at = groupCandidates(
      [
        loc({ id: "aaaaaaaaaaaa", line: 10, title: "alpha beta gamma delta", category: "correctness" }),
        loc({ id: "bbbbbbbbbbbb", line: 11, title: "alpha", category: "runtime", lane: "runtime" }),
      ],
      {},
    );
    expect(at).toHaveLength(1);
    // 1/5 = 0.2
    const below = groupCandidates(
      [
        loc({ id: "aaaaaaaaaaaa", line: 10, title: "alpha beta gamma delta epsilon", category: "correctness" }),
        loc({ id: "bbbbbbbbbbbb", line: 11, title: "alpha", category: "runtime", lane: "runtime" }),
      ],
      {},
    );
    expect(below).toHaveLength(2);
  });

  test("null-line candidates group by file + Jaccard >= 0.4 only", () => {
    // {alpha,beta} ∩ {alpha,beta,gamma,delta,epsilon} = 2/5 = 0.4
    const at = groupCandidates(
      [
        loc({ id: "aaaaaaaaaaaa", line: null, title: "alpha beta" }),
        loc({ id: "bbbbbbbbbbbb", line: null, origin: "m2", title: "alpha beta gamma delta epsilon" }),
      ],
      {},
    );
    expect(at).toHaveLength(1);
    const below = groupCandidates(
      [
        loc({ id: "aaaaaaaaaaaa", line: null, title: "alpha" }),
        loc({ id: "bbbbbbbbbbbb", line: null, origin: "m2", title: "alpha beta gamma" }),
      ],
      {},
    );
    expect(below).toHaveLength(2);
  });

  test("null-line does not merge with a lined candidate on the same file", () => {
    const groups = groupCandidates(
      [
        loc({ id: "aaaaaaaaaaaa", line: null, title: "alpha beta gamma" }),
        loc({ id: "bbbbbbbbbbbb", line: 10, origin: "m2", title: "alpha beta gamma" }),
      ],
      {},
    );
    expect(groups).toHaveLength(2);
  });

  test("never drops a candidate; each belongs to one group", () => {
    const located = [
      loc({ id: "aaaaaaaaaaaa", file: "a.go" }),
      loc({ id: "bbbbbbbbbbbb", file: "b.go" }),
      loc({ id: "cccccccccccc", file: "c.go" }),
    ];
    const groups = groupCandidates(located, {});
    const members = groups.flatMap(g => g.members);
    expect(members.sort()).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"]);
    expect(new Set(members).size).toBe(3);
  });

  test("representative is highest severity, then best evidence, then longest problem", () => {
    const groups = groupCandidates(
      [
        loc(
          { id: "lowokxxxxxxx", severity: "LOW", problem: "short", origin: "m1" },
          { evidence: "ok", line: 10 },
        ),
        loc(
          { id: "highfailedxx", severity: "HIGH", problem: "short", origin: "m2" },
          { evidence: "failed", line: 10 },
        ),
        loc(
          { id: "highoklongxx", severity: "HIGH", problem: "much more detailed problem text", origin: "m3" },
          { evidence: "ok", line: 11 },
        ),
      ],
      {},
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.members[0]).toBe("highoklongxx");
    expect(groups[0]!.evidence).toBe("ok");
  });

  test("in_diff is true only when the representative line sits in a hunk", () => {
    const located = [loc({ id: "aaaaaaaaaaaa", file: "pkg/a.go", line: 10 })];
    expect(groupCandidates(located, { "pkg/a.go": [[8, 12]] })[0]!.in_diff).toBe(true);
    expect(groupCandidates(located, { "pkg/a.go": [[1, 4]] })[0]!.in_diff).toBe(false);
    expect(groupCandidates([loc({ id: "aaaaaaaaaaaa", line: null })], { "pkg/a.go": [[1, 4]] })[0]!.in_diff).toBe(
      false,
    );
  });

  test("groups order by max severity then agreement", () => {
    const groups = groupCandidates(
      [
        loc({ id: "medoneaaaaaa", severity: "MEDIUM", file: "a.go", origin: "m1" }),
        loc({ id: "highoneaaaaa", severity: "HIGH", file: "b.go", origin: "m1" }),
        loc({ id: "medtwoaaaaaa", severity: "MEDIUM", file: "c.go", origin: "m1" }),
        loc({ id: "medtwobbbbbb", severity: "MEDIUM", file: "c.go", origin: "m2", line: 11 }),
      ],
      {},
    );
    expect(groups.map(g => g.members[0])).toEqual(["highoneaaaaa", "medtwoaaaaaa", "medoneaaaaaa"]);
    expect(groups[1]!.agreement).toBe(2);
    expect(groups[2]!.agreement).toBe(1);
  });

  test("CRITICAL outranks HIGH even with worse evidence; LOW outranks NIT", () => {
    const crit = groupCandidates(
      [
        loc({ id: "critfailedxx", severity: "CRITICAL", origin: "m1" }, { evidence: "failed", line: 10 }),
        loc({ id: "highokxxxxxx", severity: "HIGH", origin: "m2" }, { evidence: "ok", line: 10 }),
      ],
      {},
    );
    expect(crit[0]!.members[0]).toBe("critfailedxx");

    const order = groupCandidates(
      [
        loc({ id: "nitaaaaaaaaa", severity: "NIT", file: "a.go" }),
        loc({ id: "lowaaaaaaaaa", severity: "LOW", file: "m.go" }),
        loc({ id: "medaaaaaaaaa", severity: "MEDIUM", file: "z.go" }),
        loc({ id: "critaaaaaaaa", severity: "CRITICAL", file: "c.go" }),
      ],
      {},
    );
    expect(order.map(g => g.members[0])).toEqual(["critaaaaaaaa", "medaaaaaaaaa", "lowaaaaaaaaa", "nitaaaaaaaaa"]);
  });

  test("same severity prefers ok over moved over absent over failed", () => {
    const moved = groupCandidates(
      [
        loc({ id: "okshortxxxxx", severity: "HIGH", problem: "short", origin: "m1" }, { evidence: "ok", line: 10 }),
        loc(
          { id: "movedlongxxx", severity: "HIGH", problem: "much longer problem text", origin: "m2" },
          { evidence: "moved", line: 10 },
        ),
      ],
      {},
    );
    expect(moved[0]!.members[0]).toBe("okshortxxxxx");

    const absent = groupCandidates(
      [
        loc({ id: "movedshortxx", severity: "HIGH", problem: "short", origin: "m1" }, { evidence: "moved", line: 10 }),
        loc(
          { id: "absentlongxx", severity: "HIGH", problem: "much longer problem text", origin: "m2" },
          { evidence: "absent", line: 10 },
        ),
      ],
      {},
    );
    expect(absent[0]!.members[0]).toBe("movedshortxx");

    const failed = groupCandidates(
      [
        loc({ id: "absentshortx", severity: "HIGH", problem: "short", origin: "m1" }, { evidence: "absent", line: 10 }),
        loc(
          { id: "failedlongxx", severity: "HIGH", problem: "much longer problem text", origin: "m2" },
          { evidence: "failed", line: 10 },
        ),
      ],
      {},
    );
    expect(failed[0]!.members[0]).toBe("absentshortx");
  });

  test("in_diff is inclusive of hunk start and end", () => {
    const atStart = [loc({ id: "aaaaaaaaaaaa", file: "pkg/a.go", line: 8 })];
    const atEnd = [loc({ id: "aaaaaaaaaaaa", file: "pkg/a.go", line: 12 })];
    expect(groupCandidates(atStart, { "pkg/a.go": [[8, 12]] })[0]!.in_diff).toBe(true);
    expect(groupCandidates(atEnd, { "pkg/a.go": [[8, 12]] })[0]!.in_diff).toBe(true);
  });

  test("filler words do not count toward title overlap", () => {
    const groups = groupCandidates(
      [
        loc({ id: "aaaaaaaaaaaa", line: 10, title: "the alpha beta gamma delta", category: "correctness" }),
        loc({ id: "bbbbbbbbbbbb", line: 11, title: "alpha", category: "runtime", lane: "runtime" }),
      ],
      {},
    );
    expect(groups).toHaveLength(1);
  });

  test("empty titles stay separate on the null-line path", () => {
    const groups = groupCandidates(
      [
        loc({ id: "aaaaaaaaaaaa", line: null, title: "" }),
        loc({ id: "bbbbbbbbbbbb", line: null, origin: "m2", title: "!!!" }),
      ],
      {},
    );
    expect(groups).toHaveLength(2);
  });

  test("a null line does not merge with line 1 on the same file", () => {
    const groups = groupCandidates(
      [
        loc({ id: "aaaaaaaaaaaa", line: null, title: "alpha beta gamma" }),
        loc({ id: "bbbbbbbbbbbb", line: 1, origin: "m2", title: "alpha beta gamma" }),
      ],
      {},
    );
    expect(groups).toHaveLength(2);
  });

  test("the same lane is listed once; agreement counts distinct origins", () => {
    const groups = groupCandidates(
      [
        loc({ id: "aaaaaaaaaaaa", lane: "correctness", origin: "m1" }),
        loc({ id: "bbbbbbbbbbbb", lane: "correctness", origin: "m2", line: 11 }),
      ],
      {},
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.lanes).toEqual(["correctness"]);
    expect(groups[0]!.agreement).toBe(2);
  });

  test("tied severity and agreement order by file, then line, then member id", () => {
    const byFile = groupCandidates(
      [
        loc({ id: "bbbbbbbbbbbb", severity: "HIGH", file: "b.go" }),
        loc({ id: "aaaaaaaaaaaa", severity: "HIGH", file: "a.go" }),
      ],
      {},
    );
    expect(byFile.map(g => g.file)).toEqual(["a.go", "b.go"]);

    const byLine = groupCandidates(
      [
        loc({ id: "zzzzzzzzzzzz", line: null, title: "alpha" }),
        loc({ id: "aaaaaaaaaaaa", line: 1, origin: "m2", title: "zzzz unique words here" }),
      ],
      {},
    );
    expect(byLine.map(g => g.members[0])).toEqual(["zzzzzzzzzzzz", "aaaaaaaaaaaa"]);

    const byId = groupCandidates(
      [
        loc({ id: "bbbbbbbbbbbb", line: 10, title: "alpha", category: "correctness" }),
        loc({
          id: "aaaaaaaaaaaa",
          line: 10,
          title: "zzzz unique words here",
          category: "runtime",
          lane: "runtime",
        }),
      ],
      {},
    );
    expect(byId.map(g => g.members[0])).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
  });

  test("equal severity, evidence, and problem length prefer the lower id", () => {
    const groups = groupCandidates(
      [
        loc({ id: "bbbbbbbbbbbb", origin: "m2" }),
        loc({ id: "aaaaaaaaaaaa", origin: "m1" }),
      ],
      {},
    );
    expect(groups[0]!.members[0]).toBe("aaaaaaaaaaaa");
  });
});
