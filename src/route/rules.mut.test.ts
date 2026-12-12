import { describe, test, expect } from "bun:test";
import { parseRouteRules, tagCluster, hasSurface, lanesFor } from "./rules.ts";
import { clusterFiles, filesFromDiff } from "./cluster.ts";
import type { ClusterDraft } from "./types.ts";

const draft = (paths: string[], patch = "", lines = 30): ClusterDraft => ({ id: "x", files: paths.map(path => ({path, patch, added: lines, removed: 0})), added: lines, removed: 0 });
const parse = (fields: Record<string, unknown> = {}) => parseRouteRules({tags: {}, ...fields});

describe("mutation: rule configuration boundaries", () => {
  test("rejects malformed roots and mappings", () => {
    for (const value of [null, undefined, [], 3, "x"]) expect(() => parseRouteRules(value)).toThrow();
    for (const key of ["tags", "tiny_change", "lane_map", "lane_if_any", "always", "surface", "criticality_gate"]) {
      for (const value of [[], 3, "x"]) expect(() => parse({[key]: value})).toThrow();
    }
    for (const value of [null, [], 3, "x"]) {
      expect(() => parse({tags: {auth: value}})).toThrow();
      expect(() => parse({always: {review: value}})).toThrow();
    }
  });
  test("optional null configuration behaves as absent", () => {
    const base = parse();
    for (const key of ["min_confidence", "criticality_gate", "skip_globs", "tiny_change", "default_code_lanes", "frontier_tags", "lane_map", "lane_if_any", "always", "surface"]) expect(parse({[key]: null})).toEqual(base);
    expect(parse({tiny_change: {max_lines: null}})).toEqual(parse({tiny_change: {}}));
    expect(parse({always: {review: {except_tags: null, except_generated: null, except_tiny: null, require_surface: null}}}).always.review).toEqual({except_tags: [], except_generated: false, except_tiny: false, require_surface: false});
  });
  test("confidence and size accept endpoints but reject invalid inputs", () => {
    for (const n of [0, 1]) expect(parse({min_confidence: n}).min_confidence).toBe(n);
    for (const n of [-1, 1.5, NaN, Infinity, "0.5", false]) expect(() => parse({min_confidence: n})).toThrow();
    for (const n of [0, 0.5]) expect(parse({criticality_gate: {jev: n}}).criticality_gate.jev).toBe(n);
    expect(parse({tiny_change: {max_lines: 0}}).tiny_change.max_lines).toBe(0);
    for (const n of [-1, NaN, Infinity, "2"]) expect(() => parse({tiny_change: {max_lines: n}})).toThrow();
  });
  test("validates lists and policy switches", () => {
    for (const value of ["x", [1], {}, false]) {
      expect(() => parse({skip_globs: value})).toThrow();
      expect(() => parse({tags: {auth: {match: "any", globs: value}}})).toThrow();
    }
    for (const key of ["except_generated", "except_tiny", "require_surface"]) {
      for (const value of ["true", 0, []]) expect(() => parse({always: {review: {[key]: value}}})).toThrow();
      for (const value of [true, false]) expect(parse({always: {review: {[key]: value}}}).always.review![key as "except_tiny"]).toBe(value);
    }
    expect(() => parse({tags: {auth: {match: "any", patch_regex: ["["]}}})).toThrow();
  });
});

describe("mutation: consumer routing behavior", () => {
  test("all rules require nonempty retained paths; any rules can inspect patches", () => {
    const rules = parse({skip_globs: ["*.lock"], tiny_change: {max_lines: 0}, tags: {"docs-only": {match: "all", globs: ["docs/**"]}, auth: {match: "any", patch_regex: ["SECRET"]}}});
    expect(tagCluster(draft([]), rules)).toEqual({tags: [], generated: false, tiny: false, decided: false});
    expect(tagCluster(draft(["a.lock"]), rules)).toEqual({tags: [], generated: true, tiny: false, decided: true});
    expect(tagCluster(draft(["src/a.ts"], "SECRET"), rules).tags).toEqual(["auth"]);
    expect(tagCluster(draft(["src/a.ts"], ""), rules).tags).toEqual([]);
    expect(tagCluster(draft(["docs/a.md"], "SECRET"), rules).tags).toEqual(["docs-only"]);
    expect(tagCluster(draft(["docs/a.md", "src/a.ts"]), rules).tags).toEqual([]);
  });
  test("tiny threshold uses total changed lines and can be disabled", () => {
    const rules = parse({tiny_change: {max_lines: 5}});
    expect(tagCluster({...draft(["a"], "", 3), removed: 2}, rules).tiny).toBe(true);
    expect(tagCluster({...draft(["a"], "", 3), removed: 3}, rules).tiny).toBe(false);
    expect(tagCluster(draft(["a"], "", 0), parse({tiny_change: {max_lines: 0}})).tiny).toBe(false);
  });
  test("surface comes independently from tags, paths, or patch content", () => {
    const rules = parse({tags: {auth: {match: "any", globs: []}}, surface: {tags: ["auth"], globs: ["api/**"], patch_regex: ["PUBLIC"]}});
    expect(hasSurface(["auth"], draft([]), rules)).toBe(true);
    expect(hasSurface([], draft(["api/a"]), rules)).toBe(true);
    expect(hasSurface([], draft(["internal/a"], "PUBLIC"), rules)).toBe(true);
    expect(hasSurface([], draft(["internal/a"], "private"), rules)).toBe(false);
    expect(hasSurface([], draft([]), rules)).toBe(false);
  });
  test("tiny and ordinary policies preserve lane order and exclude unavailable lanes", () => {
    const rules = parse({tags: {auth: {match: "any", globs: []}}, tiny_change: {max_lines: 5, lanes: ["tiny", "missing"]}, default_code_lanes: ["code"], lane_map: {auth: ["security", "missing"]}, lane_if_any: {path: ["api/**"], missing: ["**"]}, frontier_tags: ["auth"], always: {always: {}, tagged: {except_tiny: true}, public: {require_surface: true}, skipAuth: {except_tags: ["auth"]}}, surface: {globs: ["api/**"]}});
    const all = ["public", "path", "always", "tiny", "tagged", "code", "security", "skipAuth"];
    expect(lanesFor([], draft(["api/a"]), rules, all, {tiny: true})).toEqual({lanes: ["public", "path", "always", "tiny", "skipAuth"], frontier: false, surface: true});
    expect(lanesFor(["auth"], draft(["internal/a"]), rules, all, {tiny: true})).toEqual({lanes: ["always", "tagged", "code", "security"], frontier: true, surface: false});
    expect(lanesFor([], draft(["api/a"]), rules, all, {generated: true}).lanes).toEqual([]);
  });
  test("single character diff paths are retained and clusters sort lexically", () => {
    expect(filesFromDiff("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n").map(f => f.path)).toEqual(["x"]);
    expect(clusterFiles(["z/a", "m/a", "a/a"].map(path => ({path, added: 1, removed: 0}))).map(c => c.id)).toEqual(["a", "m", "z"]);
  });
});

test("exclusive tags only suppress code and path lanes for docs alone", () => {
  const rules = parse({default_code_lanes: ["code"], lane_if_any: {path: ["**"]}, tags: {"docs-only": {match: "all", globs: ["**"]}, "tests-only": {match: "all", globs: ["**"]}}});
  const d = draft(["a"]);
  expect(tagCluster(d, rules).tags).toEqual(["docs-only"]);
  expect(lanesFor(["docs-only"], d, rules, ["path", "code"]).lanes).toEqual([]);
  expect(lanesFor(["tests-only"], d, rules, ["path", "code"]).lanes).toEqual(["path", "code"]);
  expect(lanesFor(["docs-only", "auth"], d, rules, ["path", "code"]).lanes).toEqual(["path", "code"]);
});

test("one-character patch and single-glob rules still select tags and surface", () => {
  expect(tagCluster(draft(["a"], "x"), parse({tags: {auth: {match: "any", patch_regex: ["x"]}}})).tags).toEqual(["auth"]);
  expect(tagCluster(draft(["a"]), parse({tags: {auth: {match: "any", globs: ["a"]}}})).tags).toEqual(["auth"]);
  expect(hasSurface([], draft(["a"], "x"), parse({surface: {patch_regex: ["x"]}}))).toBe(true);
  expect(tagCluster(draft(["a"], "", 1), parse({tiny_change: {max_lines: 1}})).tiny).toBe(true);
});

test("malformed configuration is rejected", () => {
  for (const value of [null, undefined, [], 3, "x"]) expect(() => parseRouteRules(value)).toThrow();
  for (const value of [null, [], 3, "x"]) expect(() => parse({tags: {auth: value}})).toThrow();
  for (const value of ["0.5", false, true, []]) expect(() => parse({criticality_gate: {jev: value}})).toThrow();
  expect(lanesFor([], draft(["a"]), parse(), ["code"], {generated: true}).frontier).toBe(false);
});
