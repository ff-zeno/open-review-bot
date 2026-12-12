import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleReview, parseDecision } from "./assemble.ts";
import { buildOrchestratorInput } from "./input.ts";
import { identityMerge } from "./merge.ts";
import type { VerdictMap } from "./types.ts";
import { mapVerdicts } from "./verdicts.ts";
import { cand, report } from "./fixture.test-helpers.ts";

const verdicts = (rows: [string, "upheld" | "refuted" | "inconclusive", string][]): VerdictMap =>
  new Map(rows.map(([id, verdict, reason]) => [id, { verdict, reason }]));

describe("orchestrator input builder", () => {
  test("a group refuted on every member goes to the compact refuted list", () => {
    const r = report();
    const doc = buildOrchestratorInput(r, identityMerge(r), verdicts([["c", "refuted", "x is\n assigned  before use at line 18"]]));
    expect(doc.refuted).toEqual([{ id: "M2", file: "svc/b.go", line: 20, title: "title c", refutation: "x is assigned before use at line 18" }]);
    expect(doc.items.map(i => i.id)).toEqual(["M1", "M3"]);
  });

  test("a partly refuted group stays a full item with verdict counts and reasons", () => {
    const r = report();
    const doc = buildOrchestratorInput(r, identityMerge(r), verdicts([["a", "refuted", "guarded"], ["b", "upheld", "ok"]]));
    const m1 = doc.items.find(i => i.id === "M1");
    expect(m1?.verdicts).toEqual({ upheld: 1, refuted: 1, inconclusive: 0, not_run: 0 });
    expect(m1?.members.map(m => [m.id, m.verdict, m.verdict_reason])).toEqual([["a", "refuted", "guarded"], ["b", "upheld", undefined]]);
    expect(m1?.agreement_count).toBe(2);
    expect(doc.refuted).toEqual([]);
  });

  test("unverified static findings are not_run and listed as static sources", () => {
    const r = report();
    const doc = buildOrchestratorInput(r, identityMerge(r), new Map());
    expect(doc.items.find(i => i.id === "M3")?.verdicts.not_run).toBe(1);
    expect(doc.static_sources).toEqual([{ rule: "opengrep:rule-x", hits: 1 }]);
  });

  test("long fields are clipped to the configured caps", () => {
    const r = report();
    r.candidates[0]!.problem = "p".repeat(5000);
    const doc = buildOrchestratorInput(r, identityMerge(r), new Map(), { problemChars: 100 });
    expect(doc.items[0]?.problem.length).toBe(100);
  });

  test("E1 replay ids map by lane and per-lane index; static candidates are skipped in the count", () => {
    const r = report();
    const v = mapVerdicts(r, [
      { finding_id: "run6~correctness:1", verdict: "refuted", reason: "r", counter_evidence: "line 5" },
      { finding_id: "run6~security:0", verdict: "upheld", reason: "u" },
      { finding_id: "run5~correctness:0", verdict: "upheld", reason: "other run" },
      { finding_id: "a", verdict: "weird", reason: "" },
    ], "run6");
    expect(v.get("c")).toEqual({ verdict: "refuted", reason: "r line 5" });
    expect(v.get("b")?.verdict).toBe("upheld");
    expect(v.get("a")?.verdict).toBe("inconclusive");
    expect(v.has("s")).toBe(false);
  });

  test("p_real is copied, maxed on the item, and sorts items descending", () => {
    const r = report();
    const v = mapVerdicts(r, [
      { finding_id: "c", verdict: "upheld", reason: "u", p_real: 0.9 },
      { finding_id: "a", verdict: "inconclusive", reason: "i", p_real: 0.2 },
      { finding_id: "b", verdict: "upheld", reason: "u", p_real: 0.4 },
    ]);
    expect(v.get("c")).toEqual({ verdict: "upheld", reason: "u", p_real: 0.9 });
    const doc = buildOrchestratorInput(r, identityMerge(r), v);
    expect(doc.items.map(i => i.id)).toEqual(["M2", "M1", "M3"]);
    expect(doc.items.map(i => i.p_real)).toEqual([0.9, 0.4, undefined]);
    expect(doc.items[1]?.members.find(m => m.id === "a")?.p_real).toBe(0.2);
  });
});

describe("review assembly", () => {
  async function tree() {
    const dir = await mkdtemp(join(tmpdir(), "orch-"));
    await mkdir(join(dir, "svc"));
    await Bun.write(join(dir, "svc/a.go"), "func f() {\n  return nil\n}\n");
    await Bun.write(join(dir, "svc/b.go"), "x := 1\n");
    return dir;
  }

  test("builds findings from candidate facts and accounts for every member", async () => {
    const r = report();
    const merged = identityMerge(r);
    const input = buildOrchestratorInput(r, merged, verdicts([["b", "upheld", ""]]));
    const res = await assembleReview(r, merged, input, {
      walkthrough: ["w"],
      keep: [{ item: "M1", priority: "P1", category: "security", effort: "moderate", title: "T", body: "B", fix: "F", agent_prompt: "A", sub_label: "Bad Label" }],
      reject: [{ item: "M2", reason: "duplicate of M1" }, { item: "M3", reason: "pattern only" }],
    }, await tree());
    expect(res.errors).toEqual([]);
    const f = res.review.findings[0];
    expect([f?.file, f?.line, f?.evidence, f?.lanes, f?.verifier, f?.sub_label, f?.effort]).toEqual(["svc/a.go", 2, "  return nil", ["correctness", "security"], "confirmed", undefined, "moderate"]);
    expect(res.review.dropped.map(d => [d.lane, d.title])).toEqual([["correctness", "title c"], ["static", "title s"]]);
    expect(res.review.lanes.find(l => l.id === "static")).toEqual({ id: "static", status: "completed", raw_findings: 1 });
  });

  test("reports undecided, unknown and twice-decided items", async () => {
    const r = report();
    const merged = identityMerge(r);
    const input = buildOrchestratorInput(r, merged, new Map());
    const res = await assembleReview(r, merged, input, {
      walkthrough: ["w"],
      keep: [{ item: "M1", priority: "P2", category: "correctness", title: "T", body: "B", fix: "F", agent_prompt: "A" }],
      reject: [{ item: "M1", reason: "x" }, { item: "M9", reason: "x" }],
    }, await tree());
    expect(res.errors.sort()).toEqual(["item M1 decided twice", "item M2 has no decision", "item M3 has no decision", "reject: unknown item 'M9'"]);
    // Undecided items are not silently lost: every member lands in dropped with an explicit reason.
    expect(res.review.dropped.filter(d => d.reason.startsWith("no orchestrator decision")).map(d => d.title)).toEqual(["title c", "title s"]);
  });

  test("a kept item whose quotes are absent at head is demoted to dropped", async () => {
    const r = report();
    const merged = identityMerge(r);
    const input = buildOrchestratorInput(r, merged, new Map());
    const res = await assembleReview(r, merged, input, {
      walkthrough: ["w"],
      keep: [{ item: "M3", priority: "P2", category: "correctness", title: "T", body: "B", fix: "F", agent_prompt: "A" }],
      reject: [{ item: "M1", reason: "x" }, { item: "M2", reason: "x" }],
    }, await tree());
    expect(res.demoted).toEqual(["M3"]);
    expect(res.review.findings).toEqual([]);
    expect(res.review.dropped.some(d => d.title === "title s" && d.reason.includes("no member's evidence quote"))).toBe(true);
  });

  test.each(["bug", "constructor", "toString", ""])("invalid keep.category %j uses the quoted category and is noted, not dropped", async category => {
    const r = report();
    const merged = identityMerge(r);
    const input = buildOrchestratorInput(r, merged, new Map());
    input.items[0]!.category = "security";
    const decision = parseDecision({
      walkthrough: ["w"],
      keep: [{ item: "M1", priority: "P1", category, title: "T", body: "B", fix: "F", agent_prompt: "A" }],
      reject: [{ item: "M2", reason: "x" }, { item: "M3", reason: "x" }],
    });
    expect(decision.keep[0]?.category_invalid).toBe(category || "(empty)");
    const res = await assembleReview(r, merged, input, decision, await tree());
    expect(res.errors).toEqual([]);
    expect(res.review.findings).toHaveLength(1);
    expect(res.review.findings[0]?.category).toBe("correctness");
    expect(res.notes).toEqual([`keep M1: category '${category || "(empty)"}' → 'correctness'`]);
  });

  test("refuted groups the model ignores are dropped with the refutation", async () => {
    const r = report();
    const merged = identityMerge(r);
    const input = buildOrchestratorInput(r, merged, verdicts([["c", "refuted", "not reachable"]]));
    const res = await assembleReview(r, merged, input, {
      walkthrough: ["w"],
      keep: [],
      reject: [{ item: "M1", reason: "x" }, { item: "M3", reason: "x" }],
    }, await tree());
    expect(res.errors).toEqual([]);
    expect(res.review.dropped.find(d => d.title === "title c")?.reason).toBe("verifier refuted: not reachable");
  });

  test("a whitespace-variant quote is repaired to the real text and line", async () => {
    const r = report();
    r.candidates[0] = cand("a", { line: 99, evidence: "return    nil" });
    const merged = identityMerge(r);
    const input = buildOrchestratorInput(r, merged, new Map());
    const res = await assembleReview(r, merged, input, {
      walkthrough: ["w"],
      keep: [{ item: "M1", priority: "P1", category: "correctness", title: "T", body: "B", fix: "F", agent_prompt: "A" }],
      reject: [{ item: "M2", reason: "x" }, { item: "M3", reason: "x" }],
    }, await tree());
    expect(res.demoted).toEqual([]);
    expect(res.review.findings[0]?.line).toBe(2);
    expect(res.review.findings[0]?.evidence).toBe("  return nil");
  });

  test("a fabricated quote is still demoted", async () => {
    const r = report();
    r.candidates[0] = cand("a", { evidence: "invented_quote_aaa" });
    r.candidates[1] = cand("b", { lane: "security", origin: "xai-oauth/grok-4.6", evidence: "invented_quote_bbb" });
    const merged = identityMerge(r);
    const input = buildOrchestratorInput(r, merged, new Map());
    const res = await assembleReview(r, merged, input, {
      walkthrough: ["w"],
      keep: [{ item: "M1", priority: "P1", category: "correctness", title: "T", body: "B", fix: "F", agent_prompt: "A" }],
      reject: [{ item: "M2", reason: "x" }, { item: "M3", reason: "x" }],
    }, await tree());
    expect(res.demoted).toEqual(["M1"]);
    expect(res.review.findings).toEqual([]);
    expect(res.review.dropped.some(d => d.title === "title a" && d.reason.includes("no member's evidence quote"))).toBe(true);
  });

  test("duplicate of a demoted keep is promoted with the target's priority", async () => {
    const r = report();
    r.candidates[0] = cand("a", { evidence: "invented_quote_aaa" });
    r.candidates[1] = cand("b", { lane: "security", origin: "xai-oauth/grok-4.6", evidence: "invented_quote_bbb" });
    const merged = identityMerge(r);
    const input = buildOrchestratorInput(r, merged, new Map());
    const res = await assembleReview(r, merged, input, {
      walkthrough: ["w"],
      keep: [{ item: "M1", priority: "P1", category: "security", title: "T1", body: "B1", fix: "F1", agent_prompt: "A1" }],
      reject: [{ item: "M2", reason: "duplicate of M1" }, { item: "M3", reason: "x" }],
    }, await tree());
    expect(res.demoted).toEqual(["M1"]);
    expect(res.review.findings).toHaveLength(1);
    expect(res.review.findings[0]?.priority).toBe("P1");
    expect(res.review.findings[0]?.file).toBe("svc/b.go");
    expect(res.review.findings[0]?.title).toBe("T1");
    expect(res.review.findings[0]?.evidence).toBe("x := 1");
  });

  test("duplicate of a rejected or missing target is promoted", async () => {
    const r = report();
    const merged = identityMerge(r);
    const input = buildOrchestratorInput(r, merged, new Map());
    const res = await assembleReview(r, merged, input, {
      walkthrough: ["w"],
      keep: [{ item: "M3", priority: "P3", category: "hygiene", title: "T3", body: "B3", fix: "F3", agent_prompt: "A3" }],
      reject: [{ item: "M1", reason: "not real" }, { item: "M2", reason: "duplicate of M1" }],
    }, await tree());
    expect(res.review.findings.some(f => f.file === "svc/b.go" && f.priority === "P1" && f.title === "title c")).toBe(true);
  });

  test("duplicate of a kept item stays rejected", async () => {
    const r = report();
    const merged = identityMerge(r);
    const input = buildOrchestratorInput(r, merged, new Map());
    const res = await assembleReview(r, merged, input, {
      walkthrough: ["w"],
      keep: [{ item: "M1", priority: "P2", category: "correctness", title: "T", body: "B", fix: "F", agent_prompt: "A" }],
      reject: [{ item: "M2", reason: "duplicate of M1" }, { item: "M3", reason: "x" }],
    }, await tree());
    expect(res.review.findings).toHaveLength(1);
    expect(res.review.dropped.some(d => d.title === "title c" && d.reason === "duplicate of M1")).toBe(true);
  });

  test("still-open minor skips populate open_minor_findings and are not new findings", async () => {
    const r = report();
    r.candidates[2] = cand("c", { severity: "LOW", file: "svc/b.go", line: 20, evidence: "x := 1", title: "unused import" });
    const merged = identityMerge(r);
    const input = buildOrchestratorInput(r, merged, new Map());
    const res = await assembleReview(r, merged, input, {
      walkthrough: ["w"],
      keep: [{ item: "M2", priority: "P3", category: "hygiene", title: "unused import", body: "B", fix: "F", agent_prompt: "A" }],
      reject: [{ item: "M1", reason: "x" }, { item: "M3", reason: "x" }],
    }, await tree(), {
      memorySkips: [{
        candidate_id: "c",
        reason: "still_open",
        fingerprint: "abcdabcdabcd",
        first_raised_pr: 9,
        url: "https://github.com/org/repo/pull/9",
        file: "svc/b.go",
        line: 20,
        title: "unused import",
        severity: "LOW",
        lane: "correctness",
      }],
    });
    expect(res.review.findings.some(f => f.title === "unused import")).toBe(false);
    expect(res.review.dropped.some(d => d.title === "unused import" && d.reason.includes("still open from an earlier review"))).toBe(true);
    expect(res.review.open_minor_findings).toEqual([{
      fingerprint: "abcdabcdabcd",
      path: "svc/b.go",
      line: 20,
      title: "unused import",
      first_raised_pr: 9,
    }]);
  });
});
