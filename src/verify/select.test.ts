import { describe, expect, test } from "bun:test";
import type { Candidate, CandidateGroup } from "../lib/types.ts";
import { DROP_SINGLE_MODEL_LOW, type PriorFinding } from "../memory/index.ts";
import { copyVerdicts, dropReasonForSkip, selectVerifyTargets } from "./select.ts";

function cand(id: string, over: Partial<Candidate> = {}): Candidate {
  return {
    id,
    source: "lane",
    lane: "hygiene",
    origin: "model-a",
    severity: "LOW",
    category: "hygiene",
    confidence: "low",
    file: "src/a.ts",
    line: 10,
    title: "unused import",
    problem: "drop it",
    evidence: "import x",
    fix: "remove",
    agent_prompt: "remove unused import",
    ...over,
  };
}

function group(id: string, members: string[], over: Partial<CandidateGroup> = {}): CandidateGroup {
  return {
    id,
    members,
    file: "src/a.ts",
    line: 10,
    agreement: members.length,
    lanes: ["hygiene"],
    evidence: "ok",
    in_diff: true,
    ...over,
  };
}

function prior(over: Partial<PriorFinding> = {}): PriorFinding {
  return {
    repo: "org/repo",
    fingerprint: "aaaaaaaaaaaa",
    file: "src/a.ts",
    line: 10,
    title: "unused import",
    outcome: "refuted",
    first_raised_pr: 7,
    source_pr: 7,
    source_job_id: "old",
    url: "https://github.com/org/repo/pull/7",
    ...over,
  };
}

describe("selectVerifyTargets", () => {
  test("one representative per duplicate group; copies map other members", () => {
    const a = cand("a", { origin: "model-a", severity: "HIGH", category: "correctness", lane: "correctness" });
    const b = cand("b", { origin: "model-b", severity: "HIGH", category: "correctness", lane: "security" });
    const sel = selectVerifyTargets([a, b], { groups: [group("G1", ["a", "b"])] });
    expect(sel.toVerify.map(c => c.id)).toEqual(["a"]);
    expect(sel.copies.get("b")).toBe("a");
    expect(sel.skips).toEqual([]);
  });

  test("copyVerdicts clones the representative verdict onto group members", () => {
    const copied = copyVerdicts(
      [{ finding_id: "a", verdict: "upheld" as const, reason: "real" }],
      new Map([["b", "a"], ["c", "a"]]),
    );
    expect(copied).toEqual([
      { finding_id: "a", verdict: "upheld", reason: "real" },
      { finding_id: "b", verdict: "upheld", reason: "real" },
      { finding_id: "c", verdict: "upheld", reason: "real" },
    ]);
  });

  test("single-model LOW is dropped and counted; two-model LOW is verified", () => {
    const solo = cand("s", { origin: "model-a", file: "src/solo.ts", line: 3, title: "nit solo" });
    const a = cand("a", { origin: "model-a" });
    const b = cand("b", { origin: "model-b", lane: "correctness" });
    const sel = selectVerifyTargets([solo, a, b], {
      groups: [group("G1", ["s"], { file: "src/solo.ts", line: 3, agreement: 1 }), group("G2", ["a", "b"], { agreement: 2 })],
    });
    expect(sel.toVerify.map(c => c.id)).toEqual(["a"]);
    expect(sel.skips.filter(s => s.reason === "single_model_low").map(s => s.candidate_id)).toEqual(["s"]);
    expect(dropReasonForSkip(sel.skips[0]!)).toBe(DROP_SINGLE_MODEL_LOW);
  });

  test("without groups, a single-model LOW still goes to verify", () => {
    const sel = selectVerifyTargets([cand("s")]);
    expect(sel.toVerify.map(c => c.id)).toEqual(["s"]);
    expect(sel.skips).toEqual([]);
  });

  test("refuted-before match with no new evidence is dropped", () => {
    const sel = selectVerifyTargets([cand("a", { severity: "HIGH" })], { prior: [prior({ outcome: "refuted" })] });
    expect(sel.toVerify).toEqual([]);
    expect(sel.skips).toHaveLength(1);
    expect(sel.skips[0]?.reason).toBe("refuted_before");
  });

  test("posted-before match is marked still-open, not re-verified", () => {
    const sel = selectVerifyTargets([cand("a", { severity: "LOW" })], {
      prior: [prior({ outcome: "posted", first_raised_pr: 7 })],
    });
    expect(sel.toVerify).toEqual([]);
    expect(sel.skips[0]?.reason).toBe("still_open");
    expect(sel.skips[0]?.first_raised_pr).toBe(7);
  });

  test("won't-fix is silent and keeps the reason", () => {
    const sel = selectVerifyTargets([cand("a", { severity: "HIGH" })], {
      prior: [prior({ outcome: "wontfix", reason: "works as designed" })],
    });
    expect(sel.toVerify).toEqual([]);
    expect(sel.skips[0]?.reason).toBe("wontfix");
    expect(sel.skips[0]?.detail).toBe("works as designed");
    expect(dropReasonForSkip(sel.skips[0]!)).toBe("won't-fix: works as designed");
  });
});
