import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { formatRelated, leaksJudgeFields, prepareBatches, repoRel, splitBatches, toFindingInput } from "./prepare.ts";
import type { VerifierFindingInput } from "./types.ts";

const JUDGE = {
  verdict: "valid",
  judge_note: "secret note",
  matched_issues: ["x"],
  checked: "file.go:1",
};

function labelled(over: Record<string, unknown> = {}) {
  return {
    severity: "HIGH",
    category: "correctness",
    confidence: "high",
    file: "pkg/a.go",
    line: 2,
    title: "t",
    problem: "p",
    evidence: "func A()",
    fix: "f",
    agent_prompt: "a",
    finding_id: "run1~x:0",
    run: "run1",
    lane_id: "run1~x",
    model: "m",
    ...JUDGE,
    ...over,
  };
}

function item(over: Partial<VerifierFindingInput> = {}): VerifierFindingInput {
  return {
    finding_id: "id",
    title: "t",
    problem: "p",
    evidence: "e",
    file: "f.go",
    line: 1,
    severity: "LOW",
    category: "hygiene",
    code_window: "w",
    ...over,
  };
}

describe("toFindingInput", () => {
  test("keeps claim fields, drops judge fields, and attaches a numbered window", async () => {
    const root = mkdtempSync(join(tmpdir(), "flux-verify-prep-"));
    mkdirSync(join(root, "pkg"));
    writeFileSync(join(root, "pkg", "a.go"), "package pkg\nfunc A() {}\n");
    const got = await toFindingInput(labelled(), root);
    expect("item" in got).toBe(true);
    if (!("item" in got)) return;
    expect(got.item.finding_id).toBe("run1~x:0");
    expect(got.item.title).toBe("t");
    expect(got.item.problem).toBe("p");
    expect(got.item.evidence).toBe("func A()");
    expect(got.item.file).toBe("pkg/a.go");
    expect(got.item.line).toBe(2);
    expect(got.item.severity).toBe("HIGH");
    expect(got.item.category).toBe("correctness");
    expect(got.item.code_window).toContain("2|func A() {}");
    expect(leaksJudgeFields(got.item)).toBe(false);
    expect(JSON.stringify(got.item)).not.toContain("secret note");
    expect(JSON.stringify(got.item)).not.toContain("matched_issues");
  });

  test("missing finding_id is an error; missing file is a code_error on the item", async () => {
    const root = mkdtempSync(join(tmpdir(), "flux-verify-prep-"));
    expect(await toFindingInput({ title: "t" }, root)).toEqual({ error: "missing finding_id" });
    const miss = await toFindingInput(labelled({ file: "gone.go" }), root);
    expect("item" in miss).toBe(true);
    if ("item" in miss) {
      expect(miss.item.code_error).toMatch(/cannot read/);
      expect(miss.item.code_window).toBe("");
    }
  });
});

describe("splitBatches / prepareBatches", () => {
  test("splits on the size boundary and leaves a short tail", () => {
    const items = [item({ finding_id: "a" }), item({ finding_id: "b" }), item({ finding_id: "c" })];
    const batches = splitBatches(items, 2);
    expect(batches.map(b => b.items.map(x => x.finding_id))).toEqual([["a", "b"], ["c"]]);
    expect(batches.map(b => b.index)).toEqual([0, 1]);
  });

  test("rejects a non-positive batch size", () => {
    expect(() => splitBatches([], 0)).toThrow();
    expect(() => splitBatches([], 1.5)).toThrow();
  });

  test("empty labelled yields no batches; non-array throws", async () => {
    const root = mkdtempSync(join(tmpdir(), "flux-verify-prep-"));
    const empty = await prepareBatches([], root, 16);
    expect(empty.batches).toEqual([]);
    expect(empty.finding_ids).toEqual([]);
    await expect(prepareBatches({}, root, 16)).rejects.toThrow(/JSON array/);
  });
});

describe("repoRel / formatRelated", () => {
  test("strips a leading tree/ prefix", () => {
    expect(repoRel("tree/pkg/a.go")).toBe("pkg/a.go");
    expect(repoRel("pkg/a.go")).toBe("pkg/a.go");
  });

  test("formats at most three related snippets", () => {
    const loc = (file: string, line: number, symbol: string) => ({ file, line, symbol });
    const text = formatRelated([
      {
        symbol: "Foo",
        kind: "func",
        callers: [],
        callees: [],
        snippets: [
          { loc: loc("a.go", 1, "Bar"), text: "func Bar() {}" },
          { loc: loc("b.go", 2, "Baz"), text: "func Baz() {}" },
          { loc: loc("c.go", 3, "Qux"), text: "func Qux() {}" },
          { loc: loc("d.go", 4, "Zap"), text: "func Zap() {}" },
        ],
      },
    ]);
    expect(text).toContain("# related a.go:1 Bar");
    expect(text).toContain("func Bar() {}");
    expect(text).toContain("func Qux() {}");
    expect(text).not.toContain("Zap");
  });

  test("empty symbols omit related", () => {
    expect(formatRelated([])).toBeUndefined();
  });
});
