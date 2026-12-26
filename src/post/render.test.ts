import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Category, DiffHunks, Effort, Manifest, ManifestLane, Review, ReviewFinding, ReviewLane } from "../lib/types.ts";
import { buildPostPlan, CATEGORY_HEADER, COMMENT_MAX, EFFORT_HEADER, writePostPlan } from "./render.ts";
import type { TriageResult } from "../triage/index.ts";

const HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function runLane(id: string): ManifestLane {
  return {
    id,
    lane: id,
    status: "run",
    agent: "lane-trusted",
    model: "anthropic/claude-sonnet-4-5",
    thinking: "low",
    task_agent: "lane-trusted--anthropic--claude-sonnet-4-5--low",
    task: "prompts/x.md",
    packet: "packets/x.md",
    output_schema: "schemas/findings.schema.json",
    redacted: false,
    matched_files: ["src/a.ts"],
  };
}

function manifest(over: Partial<Manifest> = {}): Manifest {
  return {
    schema_version: 1,
    job_id: "saas-1-aaaaaaaaaaaa",
    repo: "acme/example-service",
    pr: 1,
    head_sha: HEAD,
    base_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    base_ref: "develop",
    created_at: "2026-10-19T00:00:00.000Z",
    max_inline: 15,
    lanes: [runLane("correctness")],
    ...over,
  };
}

function finding(over: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    priority: "P1",
    category: "correctness",
    file: "src/a.ts",
    line: 4,
    title: "Off-by-one in slice",
    body: "End index is wrong.",
    fix: "Subtract one.",
    evidence: "slice(0, n)",
    agent_prompt: "Fix the slice.",
    lanes: ["correctness"],
    ...over,
  };
}

function review(findings: ReviewFinding[], over: Partial<Review> = {}): Review {
  return {
    schema_version: 1,
    job_id: "saas-1-aaaaaaaaaaaa",
    head_sha: HEAD,
    walkthrough: ["Touches src/a.ts."],
    lanes: [{ id: "correctness", status: "completed", raw_findings: findings.length } satisfies ReviewLane],
    findings,
    dropped: [],
    ...over,
  };
}

const hunks: DiffHunks = { "src/a.ts": [[1, 20]], "src/b.ts": [[10, 12]] };

describe("buildPostPlan inline selection", () => {
  test("caps inline comments at max_inline in P0-first order", () => {
    const findings = [
      finding({ priority: "P2", title: "P2 in hunk", line: 5 }),
      finding({ priority: "P0", title: "P0 first", line: 3 }),
      finding({ priority: "P0", title: "P0 second", line: 6 }),
    ];
    const plan = buildPostPlan(review(findings), manifest({ max_inline: 1 }), hunks);
    expect(plan.inline).toHaveLength(1);
    expect(plan.inline[0]?.line).toBe(3);
    expect(plan.inline[0]?.path).toBe("src/a.ts");
    expect(plan.summaryOnly.map(f => f.title)).toEqual(["P0 second", "P2 in hunk"]);
    expect(plan.extraComments).toEqual([]);
  });

  test("P3 stays in the summary even inside a hunk", () => {
    const plan = buildPostPlan(
      review([finding({ priority: "P3", title: "Nit leftover", line: 4, fix: "Delete the helper." })]),
      manifest({ max_inline: 15 }),
      hunks,
    );
    expect(plan.inline).toHaveLength(0);
    expect(plan.summaryOnly).toHaveLength(1);
    expect(plan.summaryMarkdown).toContain("| 🔵 | F001 | Nit leftover |");
    expect(plan.extraComments).toEqual([]);
    expect(plan.summaryMarkdown).toContain("1 minor (P3 findings are never posted inline), 0 over the inline cap of 15");
    expect(plan.summaryMarkdown).not.toContain("line not in diff");
  });

  test("outside-hunk findings stay in the summary", () => {
    const plan = buildPostPlan(
      review([
        finding({ title: "In hunk", line: 4 }),
        finding({ title: "Outside", file: "src/a.ts", line: 80 }),
        finding({ title: "Other file", file: "src/c.ts", line: 1 }),
      ]),
      manifest({ max_inline: 15 }),
      hunks,
    );
    expect(plan.inline.map(c => c.line)).toEqual([4]);
    expect(plan.summaryOnly.map(f => f.title)).toEqual(["Outside", "Other file"]);
    expect(plan.summaryMarkdown).toContain("| 🔴 | F002 | Outside |");
    expect(plan.extraComments).toEqual([]);
    expect(plan.inline[0]?.commit_id).toBe(HEAD);
    expect(plan.inline[0]?.side).toBe("RIGHT");
  });

  test("null line is summary-only as not in the diff", () => {
    const plan = buildPostPlan(review([finding({ line: null, title: "File-level" })]), manifest(), hunks);
    expect(plan.inline).toHaveLength(0);
    expect(plan.summaryOnly[0]?.title).toBe("File-level");
    expect(plan.summaryMarkdown).toContain("| 🔴 | F001 | File-level |");
    expect(plan.extraComments).toEqual([]);
  });

  test("hunk start and end lines are eligible; one past the end is not", () => {
    const plan = buildPostPlan(
      review([
        finding({ title: "Start", file: "src/b.ts", line: 10 }),
        finding({ title: "End", file: "src/b.ts", line: 12 }),
        finding({ title: "Past", file: "src/b.ts", line: 13 }),
      ]),
      manifest({ max_inline: 15 }),
      hunks,
    );
    expect(plan.inline.map(c => c.line)).toEqual([10, 12]);
    expect(plan.summaryOnly.map(f => f.title)).toEqual(["Past"]);
  });

  test("max_inline of 0 sends every finding to the summary", () => {
    const plan = buildPostPlan(
      review([finding({ title: "In hunk", line: 4 })]),
      manifest({ max_inline: 0 }),
      hunks,
    );
    expect(plan.inline).toHaveLength(0);
    expect(plan.summaryOnly).toHaveLength(1);
    expect(plan.summaryMarkdown).toContain("| 🔴 | F001 | In hunk |");
    expect(plan.extraComments).toEqual([]);
  });

  test("escapes pipe characters in table cells", () => {
    const plan = buildPostPlan(review([finding({ title: "A | B", line: 4 })]), manifest(), hunks);
    expect(plan.summaryMarkdown).toContain("A \\| B");
  });

  test("lists still-open findings and dropped counts in the summary", () => {
    const plan = buildPostPlan(review([], {
      dropped: [
        { lane: "correctness", file: "src/a.ts", line: 4, title: "unused import", reason: "still open from an earlier review (#9) https://github.com/org/repo/pull/9" },
        { lane: "hygiene", file: "src/b.ts", line: 2, title: "nit", reason: "single-model LOW/NIT" },
        { lane: "correctness", file: "src/c.ts", line: 3, title: "old", reason: "refuted in an earlier review" },
        { lane: "hygiene", file: "src/d.ts", line: 1, title: "style", reason: "won't-fix: intentional" },
      ],
      open_minor_findings: [{ fingerprint: "abcdabcdabcd", path: "src/a.ts", line: 4, title: "unused import", first_raised_pr: 9 }],
    }), manifest(), hunks);
    expect(plan.summaryMarkdown).toContain("Still open from an earlier review:");
    expect(plan.summaryMarkdown).toContain("src/a.ts:4 unused import");
    expect(plan.summaryMarkdown).toContain("Dropped before posting: 1 single-model LOW/NIT, 1 previously refuted, 1 won't-fix.");
    expect(plan.inline).toHaveLength(0);
  });
});

/** Parses every overflow list the way a reader would: its stated range and the entries it holds. */
function overflowLists(plan: ReturnType<typeof buildPostPlan>) {
  const comments = [plan.summaryMarkdown, ...plan.extraComments.map(c => c.body)];
  const lists = comments.flatMap((body, comment) => body.split("<details>").slice(1).map(block => {
    const m = block.match(/^<summary>Findings without an inline comment: entries (\d+)–(\d+) of (\d+)<\/summary>/)!;
    const text = block.slice(block.indexOf("text\n") + 5, block.lastIndexOf("\n`"));
    const entries = text.split("\n\n").map(e => {
      const h = e.match(/^(F\d{3,}) \[(P[0-3])\] (\S+) \(([a-z ]+)\)\n--> /)!;
      return { id: h[1]!, priority: h[2]!, loc: h[3]!, reason: h[4]!, text: e };
    });
    return { comment, a: Number(m[1]), b: Number(m[2]), total: Number(m[3]), entries };
  }));
  return { comments, lists, entries: lists.flatMap(l => l.entries) };
}

function expectExactRanges(lists: ReturnType<typeof overflowLists>["lists"], total: number) {
  let next = 1;
  for (const l of lists) {
    expect({ a: l.a, total: l.total, n: l.entries.length }).toEqual({ a: next, total, n: l.b - l.a + 1 });
    next = l.b + 1;
  }
  expect(next).toBe(total + 1);
}

const inlineId = (body: string) => body.split("\n").at(-1)!.match(/^`(F\d{3,})` · review `/)![1];

test("summary reports reduced coverage grouped by failed lane family", () => {
  const deepseek = { ...runLane("correctness"), model: "deepinfra-flux/deepseek-ai/DeepSeek-V4.1-Flash-1017" };
  const anthropic = runLane("security");
  const plan = buildPostPlan(
    review([finding()], {
      lanes: [
        { id: "correctness", status: "failed", raw_findings: 0, reason: "402 You need positive balance to do inference" },
        { id: "security", status: "completed", raw_findings: 1 },
      ],
    }),
    manifest({ lanes: [deepseek, anthropic] }),
    hunks,
  );
  expect(plan.summaryMarkdown.split("\n")[1]).toBe("⚠️ Reduced coverage: 1 of 2 finder lanes failed — DeepSeek: 402 You need positive balance to do inference. Findings come from the remaining lanes only.");
});

test("summary omits reduced coverage when every lane completed", () => {
  const plan = buildPostPlan(review([finding()]), manifest(), hunks);
  expect(plan.summaryMarkdown).not.toContain("Reduced coverage:");
});

describe("overflow publication", () => {
  // case: POVF-001
  // case: POVF-002
  test("exactly max_inline eligible findings: all inline, no overflow list or reason line", () => {
    const plan = buildPostPlan(review([finding({ line: 3 }), finding({ line: 4 })]), manifest({ max_inline: 2 }), hunks);
    expect(plan.inline.map(c => inlineId(c.body))).toEqual(["F001", "F002"]);
    expect(plan.summaryOnly).toEqual([]);
    expect(plan.summaryMarkdown).not.toContain("<details>");
    expect(plan.summaryMarkdown).not.toContain("Not posted inline");
    expect(plan.extraComments).toEqual([]);
  });

  // case: POVF-005
  test("max_inline 0 overflows every eligible finding with the inline-cap reason and counts", () => {
    const plan = buildPostPlan(review([finding({ line: 3 }), finding({ line: 4 })]), manifest({ max_inline: 0 }), hunks);
    expect(plan.inline).toEqual([]);
    expect(plan.summaryMarkdown).toContain("Not posted inline: 2 of 2 findings: 0 minor (P3 findings are never posted inline), 2 over the inline cap of 0, 0 outside the diff, 0 without a line.");
    expect(overflowLists(plan).entries.map(e => [e.id, e.reason])).toEqual([["F001", "inline cap"], ["F002", "inline cap"]]);
  });

  // case: POVF-006
  test("equal priorities keep original order for the last inline slot; IDs stay original positions", () => {
    const plan = buildPostPlan(review([finding({ line: 3, title: "First" }), finding({ line: 4, title: "Second" })]), manifest({ max_inline: 1 }), hunks);
    expect(plan.inline.map(c => inlineId(c.body))).toEqual(["F001"]);
    expect(overflowLists(plan).entries.map(e => [e.id, e.priority, e.reason])).toEqual([["F002", "P1", "inline cap"]]);
  });

  // case: POVF-007
  // case: POVF-008
  // case: POVF-014
  test("each overflow entry states its own reason and priority, and the counts match", () => {
    const plan = buildPostPlan(review([
      finding({ priority: "P3", line: 3 }),
      finding({ priority: "P1", line: null, file: "src/a.ts" }),
      finding({ priority: "P1", line: 80 }),
      finding({ priority: "P0", line: 4 }),
    ]), manifest({ max_inline: 15 }), hunks);
    expect(plan.inline.map(c => inlineId(c.body))).toEqual(["F004"]);
    expect(overflowLists(plan).entries.map(e => `${e.id} [${e.priority}] ${e.loc} (${e.reason})`)).toEqual([
      "F002 [P1] src/a.ts (no line)",
      "F003 [P1] src/a.ts:80 (outside diff)",
      "F001 [P3] src/a.ts:3 (minor)",
    ]);
    expect(plan.summaryMarkdown).toContain("Not posted inline: 3 of 4 findings: 1 minor (P3 findings are never posted inline), 0 over the inline cap of 15, 1 outside the diff, 1 without a line. They are listed after the table as entries 1–3, in order.");
  });

  // case: POVF-003
  // case: POVF-004
  // case: POVF-011
  // case: POVF-012
  test("overflow split across comments states exact contiguous ranges; IDs and entries survive re-render and other caps", () => {
    const findings = Array.from({ length: 120 }, (_, i) => finding({
      priority: i % 3 === 0 ? "P2" : "P3",
      line: (i % 20) + 1,
      title: `Finding ${i + 1} ${"x".repeat(i % 7 === 0 ? 400 : 20)}`,
      body: `Problem ${i + 1}.`,
    }));
    const r = review(findings);
    const at = (commentMax: number) => buildPostPlan(r, manifest({ max_inline: 3 }), hunks, undefined, { commentMax });
    const small = at(4_000);
    const parsed = overflowLists(small);
    expect(parsed.lists.length).toBeGreaterThan(3);
    expectExactRanges(parsed.lists, 117);
    for (const c of parsed.comments) expect(c.length).toBeLessThanOrEqual(4_000);
    // No list repeats the total as its own count.
    for (const c of parsed.comments) expect(c).not.toContain("(117)");
    expect(new Set(parsed.entries.map(e => e.id)).size).toBe(117);
    for (const e of parsed.entries) expect(e.text).toContain(`Finding ${Number(e.id.slice(1))} `);
    expect(JSON.stringify(at(4_000))).toBe(JSON.stringify(small));
    for (const cap of [6_000, COMMENT_MAX]) {
      const other = overflowLists(at(cap));
      expectExactRanges(other.lists, 117);
      expect(other.entries).toEqual(parsed.entries);
    }
  });

  test("an entry that cannot fit even a fresh comment fails the plan instead of being cut", () => {
    const r = review([finding({ priority: "P3", title: "y".repeat(5_000) })]);
    expect(() => buildPostPlan(r, manifest(), hunks, undefined, { commentMax: 4_000 })).toThrow("finding F001 does not fit in one 4000-character comment");
  });

  // case: POVF-009
  test("a rerun job id identifies the review on every comment that carries IDs, without cross-review claims", () => {
    const job = `example-service-1-${HEAD}-r2`;
    const findings = Array.from({ length: 60 }, (_, i) => finding({ priority: i ? "P3" : "P1", line: 4, title: `T${i} ${"z".repeat(100)}` }));
    const plan = buildPostPlan(review(findings, { job_id: job }), manifest({ job_id: job }), hunks, undefined, { commentMax: 3_000 });
    const ref = `review \`${job}\` at \`${HEAD}\``;
    expect(plan.extraComments.length).toBeGreaterThan(1);
    for (const c of [plan.summaryMarkdown, ...plan.extraComments.map(e => e.body)]) expect(c).toContain(ref);
    expect(plan.inline[0]!.body.split("\n").at(-1)).toBe(`\`F001\` · ${ref}`);
    expect(plan.summaryMarkdown).toContain(`Finding IDs F001–F060 are positions in ${ref}; they do not identify findings in any other review.`);
  });

  // case: POVF-010
  test("IDs come from original positions and widen past three digits only when needed", () => {
    const findings = Array.from({ length: 1000 }, (_, i) => finding({ priority: "P3", line: 4, title: `Pos ${i + 1}` }));
    findings[999] = finding({ priority: "P0", line: 4, title: "Pos 1000" });
    findings[41] = finding({ priority: "P1", line: 80, title: "Pos 42" });
    const plan = buildPostPlan(review(findings), manifest(), hunks);
    expect(plan.inline.map(c => inlineId(c.body))).toEqual(["F1000"]);
    const all = [plan.summaryMarkdown, ...plan.extraComments.map(c => c.body)].join("\n");
    expect(all).toContain("| ⛔ | F1000 | Pos 1000 |");
    const entries = overflowLists(plan).entries;
    expect(entries[0]).toMatchObject({ id: "F042", priority: "P1", reason: "outside diff" });
    expect(entries[1]).toMatchObject({ id: "F001", priority: "P3" });
    expect(entries.some(e => e.id === "F1000")).toBe(false);
  });

  // case: POVF-015
  test("an inline finding has the same ID on its comment and in the table, and is absent from the overflow list", () => {
    const findings = Array.from({ length: 42 }, (_, i) => finding({ priority: "P3", line: 4, title: `Nit ${i + 1}` }));
    findings[41] = finding({ priority: "P0", line: 5, title: "Critical one" });
    const plan = buildPostPlan(review(findings), manifest(), hunks);
    expect(plan.inline.map(c => inlineId(c.body))).toEqual(["F042"]);
    expect(plan.summaryMarkdown).toContain("| ⛔ | F042 | Critical one |");
    expect(overflowLists(plan).entries.map(e => e.id)).not.toContain("F042");
  });

  test("leaving out already-posted findings keeps the IDs of the rest", () => {
    const findings = [finding({ line: 3, title: "A" }), finding({ line: 4, title: "B" }), finding({ priority: "P3", line: 5, title: "C" })];
    const plan = buildPostPlan(review(findings), manifest(), hunks, undefined, { omit: new Set([0]) });
    expect(plan.inline.map(c => inlineId(c.body))).toEqual(["F002"]);
    expect(plan.summaryMarkdown.split("\n")[0]).toBe("**open-review-bot** · 🔴 1 PRIORITY-1 · 🔵 1 minor · reviewed aaaaaaa");
    expect(overflowLists(plan).entries.map(e => e.id)).toEqual(["F003"]);
    expect(plan.summaryMarkdown).toContain("1 of 3 findings were already posted on this PR and are left out here; their IDs are skipped.");
    expect(plan.summaryMarkdown).toContain("Not posted inline: 1 of 2 findings:");
    expect(plan.summaryMarkdown).not.toMatch(/\| F001 \|/);
  });
});

describe("approved comment format", () => {
  test("triage metadata appears directly below the header only when present", () => {
    const r = review([finding()]);
    const m = manifest();
    const present = buildPostPlan(r, m, hunks, {
      shape: "focused",
      selected: [{ lane: "correctness", p: 0.9 }],
      skipped: [{ lane: "docs", p: 0.1, reason: "low probability" }],
      facts: {
        base: "main", title: "fix: behavior", conventional_type: "fix",
        files: { code: 1, tests: 0, docs: 0, generated: 0, lockfile: 0 },
        changed_lines: { code: 4, tests: 0, docs: 0, generated: 0, lockfile: 0 },
        added_lines: { code: 4, tests: 0, docs: 0, generated: 0, lockfile: 0 },
        removed_lines: { code: 0, tests: 0, docs: 0, generated: 0, lockfile: 0 },
        weighted_code_lines: 4, deletion_ratio: 0,
        sensitive_paths: [],
        mechanical_p: null, critical_behavior_p: null,
      },
      guardrails: [], cost_usd: 0, mechanical_p: null, critical_behavior_p: null,
      shape_reasons: ["sensitive path -> at least focused"],
      run_all_triggered: false, run_all_triggered_reason: null,
      ensemble: "standard", is_release: false,
    });
    expect(present.summaryMarkdown.split("\n").slice(1, 5)).toEqual([
      "Review shape: focused · lanes: correctness · skipped: docs (p 0.10)",
      "Finding IDs F001–F001 are positions in review `saas-1-aaaaaaaaaaaa` at `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`; they do not identify findings in any other review.",
      "",
      "|  | ID | Title | Location |",
    ]);
    const absent = buildPostPlan(r, m, hunks);
    expect(absent.summaryMarkdown).not.toContain("Review shape:");
    expect(absent.summaryMarkdown.split("\n")[1]).toStartWith("Finding IDs F001–F001");
    expect(absent.summaryMarkdown.split("\n")[2]).toBe("");
  });

  test("a triage skip with nothing found approves with a plain reason; anything else stays a comment", () => {
    const t = (shape: "skip" | "compact"): TriageResult => ({
      shape, selected: [], skipped: [],
      facts: {
        base: "main", title: "chore: types", conventional_type: "chore",
        files: { code: 0, tests: 0, docs: 0, generated: 3, lockfile: 0 },
        changed_lines: { code: 0, tests: 0, docs: 0, generated: 90, lockfile: 0 },
        added_lines: { code: 0, tests: 0, docs: 0, generated: 90, lockfile: 0 },
        removed_lines: { code: 0, tests: 0, docs: 0, generated: 0, lockfile: 0 },
        weighted_code_lines: 0, deletion_ratio: 0, sensitive_paths: [],
        mechanical_p: null, critical_behavior_p: null,
      },
      guardrails: [], cost_usd: 0, mechanical_p: null, critical_behavior_p: null,
      shape_reasons: [], run_all_triggered: false, run_all_triggered_reason: null,
      ensemble: "standard", is_release: false,
    });
    const approved = buildPostPlan(review([]), manifest(), hunks, t("skip"));
    expect(approved.event).toBe("APPROVE");
    expect(approved.summaryMarkdown).toContain("only 3 generated files");
    expect(buildPostPlan(review([finding({ priority: "P3" })]), manifest(), hunks, t("skip")).event).toBe("COMMENT");
    expect(buildPostPlan(review([]), manifest(), hunks, t("compact")).event).toBe("COMMENT");
    expect(buildPostPlan(review([]), manifest(), hunks).event).toBe("COMMENT");
  });

  test("header counts priorities, labels P3 as minor, and uses the short SHA", () => {
    const plan = buildPostPlan(
      review([
        finding({ priority: "P1", title: "One", line: 4 }),
        finding({ priority: "P2", title: "Two", line: 5 }),
        finding({ priority: "P3", title: "Nit", line: 6 }),
      ]),
      manifest(),
      hunks,
    );
    expect(plan.summaryMarkdown.split("\n")[0]).toBe("**open-review-bot** · 🔴 1 PRIORITY-1 · 🟠 1 PRIORITY-2 · 🔵 1 minor · reviewed aaaaaaa");
  });

  test("inline body is structured fields with category, no sub-label, no agent prompt, no marker", () => {
    const f = finding({
      sub_label: "off-by-one",
      lanes: ["correctness#2"],
      body: "End index is wrong. Two independent lanes reported this and the verifier upheld it. Trigger: n=0 slice.",
      evidence: "slice(0, n)",
    });
    const plan = buildPostPlan(review([f]), manifest(), hunks);
    const body = plan.inline[0]?.body ?? "";
    expect(body.startsWith("🐞 Correctness | 🔴 PRIORITY-1")).toBe(true);
    expect(body).toContain("**Off-by-one in slice**");
    expect(body).toContain("**Problem** End index is wrong.");
    expect(body).toContain("**Trigger** n=0 slice.");
    expect(body).toContain("**Fix** Subtract one.");
    expect(body).not.toContain("```");
    expect(body).not.toContain("off-by-one");
    expect(body).not.toContain("correctness#2");
    expect(body).not.toContain("Prompt for AI");
    expect(body).not.toContain("<!--");
    expect(body).not.toContain("Two independent lanes");
    expect(body).not.toContain("verifier");
    expect(plan.summaryMarkdown).not.toContain("#fp-");
    expect(plan.summaryMarkdown).not.toContain("Prompt for AI");
    expect(plan.summaryMarkdown).not.toContain("<!--");
    expect(plan.summaryMarkdown).not.toMatch(/Lane |anthropic|claude-sonnet|openai|grok|cost/i);
    expect(plan.summaryMarkdown).not.toContain("Walkthrough");
    expect(plan.summaryMarkdown).toContain("| 🔴 | F001 | Off-by-one in slice | [a.ts:4](https://github.com/acme/example-service/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/a.ts#L4) |");
    expect(plan.summaryMarkdown).not.toContain("End index is wrong.");
  });

  test("omits the effort segment when effort is missing", () => {
    const body = buildPostPlan(review([finding()]), manifest(), hunks).inline[0]?.body ?? "";
    expect(body.split("\n")[0]).toBe("🐞 Correctness | 🔴 PRIORITY-1");
  });

  test("header maps cover every category and effort", () => {
    for (const category of Object.keys(CATEGORY_HEADER) as Category[]) {
      const line = buildPostPlan(review([finding({ category, effort: "quick" })]), manifest(), hunks).inline[0]?.body.split("\n")[0];
      expect(line).toBe(`${CATEGORY_HEADER[category]} | 🔴 PRIORITY-1 | ⚡ Quick win`);
    }
    for (const effort of Object.keys(EFFORT_HEADER) as Effort[]) {
      const line = buildPostPlan(review([finding({ effort })]), manifest(), hunks).inline[0]?.body.split("\n")[0];
      expect(line).toBe(`🐞 Correctness | 🔴 PRIORITY-1 | ${EFFORT_HEADER[effort]}`);
    }
  });

  test("findings without an inline comment get one collapsed list of location and issue, no fixes", () => {
    const plan = buildPostPlan(
      review([
        finding({ title: "In hunk", body: "INLINE_PROBLEM unique.", fix: "INLINE_FIX." }),
        finding({ title: "Outside", line: 80, body: "OUTSIDE_PROBLEM unique. Trigger: never.", fix: "OUTSIDE_FIX." }),
        finding({ priority: "P3", title: "Nit <b>", body: "NIT_PROBLEM uses ```x``` and the paragraph `<p>Cost is 0.</p>`. Second sentence.", fix: "NIT_FIX." }),
      ]),
      manifest(),
      hunks,
    );
    expect(plan.summaryMarkdown).toContain("| 🔴 | F001 | In hunk |");
    expect(plan.summaryMarkdown).toContain("| 🔵 | F003 | Nit");
    expect(plan.summaryMarkdown).not.toContain("INLINE_PROBLEM");
    const lists = plan.summaryMarkdown.split("<details>").slice(1);
    expect(lists).toHaveLength(1);
    expect(lists[0]).toContain("<summary>Findings without an inline comment: entries 1–2 of 2</summary>");
    expect(plan.summaryMarkdown).toContain("Not posted inline: 2 of 3 findings: 1 minor (P3 findings are never posted inline), 0 over the inline cap of 15, 1 outside the diff, 0 without a line. They are listed after the table as entries 1–2, in order.");
    expect(lists[0]).toContain(
      "F002 [P1] src/a.ts:80 (outside diff)\n--> Outside. OUTSIDE_PROBLEM unique.\n\nF003 [P3] src/a.ts:4 (minor)\n--> Nit <b>. NIT_PROBLEM uses ```x``` and the paragraph: Cost is 0.\n````",
    );
    // One code block, fenced longer than any backtick run inside so the text cannot close it early.
    expect(lists[0]).toMatch(/\n````text\nF002 \[P1\] src\/a\.ts:80 \(outside diff\)\n[\s\S]*\n````\n\n<\/details>/);
    expect(lists[0]).not.toContain("OUTSIDE_FIX");
    expect(lists[0]).not.toContain("NIT_FIX");
    expect(plan.extraComments).toEqual([]);
  });

  test("Unconfirmed becomes Not verified; lane prefixes are stripped", () => {
    const plan = buildPostPlan(
      review([
        finding({
          body: "redactMetaQuerySecrets misses client_secret. The security lane reports that exchangeLongLived sends it. Unconfirmed: the live URL was not fetched.",
        }),
      ]),
      manifest(),
      hunks,
    );
    const body = plan.inline[0]?.body ?? "";
    expect(body).toContain("Not verified: the live URL was not fetched.");
    expect(body).not.toContain("Unconfirmed:");
    expect(body).not.toContain("security lane");
    expect(body).toContain("exchangeLongLived sends it");
    const recap = buildPostPlan(
      review([finding({ body: "The lane reports the column as tinyint DEFAULT NULL." })]),
      manifest(),
      hunks,
    );
    expect(recap.inline[0]?.body).toContain("**Problem** the column as tinyint DEFAULT NULL.");
    expect(recap.inline[0]?.body).not.toContain("lane reports");
    expect(
      buildPostPlan(review([finding({ body: "SELECT 1 FROM ... WHERE x." })]), manifest(), hunks).inline[0]?.body,
    ).toContain("FROM ... WHERE");
  });

  test("inline comments have no trailing code fence", () => {
    const plan = buildPostPlan(
      review([
        finding({ fix: "return n - 1;", evidence: "slice(0, n)" }),
        finding({ title: "Diffy", line: 5, fix: "-oldLine()\n+newLine()\n", evidence: "" }),
      ]),
      manifest(),
      hunks,
    );
    expect(plan.inline[0]?.body).not.toContain("```");
    expect(plan.inline[1]?.body).not.toContain("```");
    expect(plan.inline[0]?.body).toContain("**Fix** return n - 1;");
  });
});

describe("writePostPlan", () => {
  const temps: string[] = [];
  afterEach(async () => {
    await Promise.all(temps.splice(0).map(d => rm(d, { recursive: true, force: true })));
  });

  test("writes summary.md, inline/NN.md, and inline.json with posting fields", async () => {
    const dir = await mkdtemp(join(tmpdir(), "open-review-bot-post-"));
    temps.push(dir);
    const plan = buildPostPlan(
      review([
        finding({ title: "First", line: 4 }),
        finding({ title: "Second", line: 5, priority: "P2" }),
      ]),
      manifest(),
      hunks,
    );
    await writeFile(join(dir, "stale.md"), "old");
    await writePostPlan(plan, dir);
    const summary = await readFile(join(dir, "summary.md"), "utf8");
    expect(summary.endsWith("\n")).toBe(true);
    expect(summary.startsWith("**open-review-bot** · 🔴 1 PRIORITY-1 · 🟠 1 PRIORITY-2 · reviewed aaaaaaa")).toBe(true);
    expect(summary).not.toContain("Details for");
    const records = JSON.parse(await readFile(join(dir, "inline.json"), "utf8")) as unknown;
    expect(records).toEqual([
      { path: "src/a.ts", line: 4, side: "RIGHT", commit_id: HEAD, body: plan.inline[0]!.body },
      { path: "src/a.ts", line: 5, side: "RIGHT", commit_id: HEAD, body: plan.inline[1]!.body },
    ]);
    expect(await readFile(join(dir, "inline/01.md"), "utf8")).toBe(`${plan.inline[0]!.body}\n`);
    expect(await readFile(join(dir, "inline/02.md"), "utf8")).toBe(`${plan.inline[1]!.body}\n`);
    expect((await readdir(join(dir, "inline"))).sort()).toEqual(["01.md", "02.md"]);
    expect((await readdir(dir)).filter(n => n.startsWith("details-"))).toEqual([]);
  });

  test("summary-only findings write no details files and remove stale artifacts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "open-review-bot-post-"));
    temps.push(dir);
    const plan = buildPostPlan(
      review([finding({ priority: "P3", title: "Nit leftover", line: 4, fix: "Delete the helper." })]),
      manifest(),
      hunks,
    );
    await writeFile(join(dir, "details-2.md"), "stale extra");
    await writePostPlan(plan, dir);
    expect((await readdir(dir)).filter(n => /^details-\d+\.md$/.test(n))).toEqual([]);
    expect(await readFile(join(dir, "summary.md"), "utf8")).toContain("| 🔵 | F001 | Nit leftover |");
  });


  test("splits the findings table across extra comments when it exceeds 60K", async () => {
    const dir = await mkdtemp(join(tmpdir(), "open-review-bot-post-"));
    temps.push(dir);
    const findings = Array.from({ length: 900 }, (_, i) =>
      finding({
        priority: "P3",
        title: `${"Long title for table overflow ".repeat(2)}${i}`,
        file: "src/very/long/path/to/module/file.ts",
        line: i + 1,
        body: "Short.",
        fix: "Fix.",
      }),
    );
    const plan = buildPostPlan(review(findings), manifest(), hunks);
    expect(plan.extraComments.some(c => c.kind === "table")).toBe(true);
    expect(plan.summaryMarkdown.length).toBeLessThanOrEqual(COMMENT_MAX);
    await writePostPlan(plan, dir);
    const summaryParts = (await readdir(dir)).filter(n => /^summary(-\d+)?\.md$/.test(n));
    for (const name of summaryParts) {
      expect((await readFile(join(dir, name), "utf8")).length).toBeLessThanOrEqual(COMMENT_MAX);
    }
    const rendered = [plan.summaryMarkdown, ...plan.extraComments.map(c => c.body)].join("\n");
    expect(rendered.split("\n").filter(line => line.startsWith("| 🔵 |"))).toHaveLength(findings.length);
    expect(plan.extraComments[0]?.kind).toBe("table");
    expect(plan.extraComments[0]?.body).toContain("open-review-bot findings (continued 2/");
    expect(plan.extraComments.some(c => c.kind === "details")).toBe(true);
    expect(plan.extraComments.every(c => c.body.length <= COMMENT_MAX)).toBe(true);
    expect(rendered.split("\n").filter(line => /^F\d{3} \[P3\] src\/very\/long\/path/.test(line))).toHaveLength(findings.length);
  });

  test("emits a static checks skipped warning when staticErrors are present", () => {
    const plan = buildPostPlan(
      review([finding({ line: 4 })]),
      manifest(),
      hunks,
      undefined,
      { staticErrors: ["react-ts static: skip tsc/eslint (no node_modules in checkout)"] },
    );
    expect(plan.summaryMarkdown).toContain("⚠️ Static checks skipped: react-ts static: skip tsc/eslint (no node_modules in checkout).");

    const fromManifest = buildPostPlan(
      review([]),
      manifest({
        lanes: [
          runLane("correctness"),
          { id: "static", lane: "static", status: "skipped", skip_reason: "static checks skipped: opengrep missing" },
        ],
      }),
      hunks,
    );
    expect(fromManifest.summaryMarkdown).toContain("⚠️ Static checks skipped: opengrep missing.");

    const clean = buildPostPlan(review([]), manifest(), hunks, undefined, { staticErrors: [] });
    expect(clean.summaryMarkdown).not.toContain("Static checks skipped");
  });
});
