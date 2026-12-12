import { expect, test } from "bun:test";
import { resolve } from "node:path";
import type { GlobalConfig, RepoConfig } from "../lib/types.ts";
import type { DecisionClient } from "../route/types.ts";
import { runTriage } from "./index.ts";

const cfg = { root: resolve(import.meta.dir, "../..") } as GlobalConfig;
const lanes = ["correctness", "security", "runtime", "contracts", "tests"];
const repo: RepoConfig = { name: "owner/example", pack: "go", base_branches: ["main"], clone_url: "", max_inline: 10, gitleaks_config: null, deny_paths: [], sensitive_paths: ["auth/**"], lanes: Object.fromEntries(lanes.map(lane => [lane, { triggers: ["**"] }])) };
function diff(n: number, lines = 1, prefix = "src"): string {
  return Array.from({ length: n }, (_, i) => `diff --git a/${prefix}/f${i}.go b/${prefix}/f${i}.go\n--- a/${prefix}/f${i}.go\n+++ b/${prefix}/f${i}.go\n@@ -0,0 +1,${lines} @@\n${Array.from({ length: lines }, () => "+x").join("\n")}\n`).join("");
}
function client(p = .8, critical = .01): DecisionClient {
  return { id: "openai", async decide(input) { return { tags: [], frontier: false, confidence: 1, usage: { input_tokens: 100, output_tokens: 0 }, probabilities: Object.fromEntries(Object.keys(input.predicates!).map(name => [name, name === "critical_behavior" ? critical : name === "mechanical" ? .01 : p])) }; } };
}
test("code and sensitive paths override low probabilities; explicit full wins", async () => {
  const small = await runTriage({ diff: diff(1), repo, cfg, client: client(.01) });
  expect(small.shape).toBe("compact");
  expect(small.selected.map(x => x.lane)).toEqual(["correctness"]);
  const sensitive = await runTriage({ diff: diff(1, 1, "auth"), repo, cfg, client: client(.01) });
  expect(sensitive.shape).toBe("focused");
  expect(sensitive.selected.map(x => x.lane)).toEqual(["correctness", "security"]);
  const forced = await runTriage({ diff: diff(1), repo, cfg, client: client(.01), forceFull: true });
  expect(forced.shape).toBe("full");
  expect(forced.selected.map(x => x.lane).sort()).toEqual([...lanes].sort());
});
test("compact and full file and line boundaries are inclusive as specified", async () => {
  const run = (files: number, lines: number) => runTriage({ diff: diff(files, lines), repo, cfg, client: client() });
  expect((await run(10, 30)).shape).toBe("compact");
  expect((await run(10, 31)).shape).toBe("focused");
  expect((await run(11, 1)).shape).toBe("focused");
  expect((await run(40, 50)).shape).toBe("focused");
  expect((await run(41, 1)).shape).toBe("focused");
  expect((await run(40, 51)).shape).toBe("focused");
});
test("selected lane count does not reduce depth; critical behavior adds focused security", async () => {
  const few: DecisionClient = { ...client(), async decide(input) { const out = await client(.01).decide(input); out.probabilities!.runtime = .9; out.probabilities!.tests = .9; return out; } };
  expect((await runTriage({ diff: diff(20), repo, cfg, client: few })).shape).toBe("focused");
  expect((await runTriage({ diff: diff(1), repo, cfg, client: client(.8, .9) })).shape).toBe("focused");
});
test("master is more sensitive, not forced full", async () => {
  expect((await runTriage({ diff: diff(1), repo, cfg, client: client(.25), baseBranch: "master" })).shape).toBe("compact");
  expect((await runTriage({ diff: diff(8), repo, cfg, client: client(.25), baseBranch: "master" })).shape).toBe("focused");
  expect((await runTriage({ diff: diff(31), repo, cfg, client: client(), baseBranch: "master" })).shape).toBe("full");
});
test("decision failure falls back to every triggered lane with reason", async () => {
  const failing: DecisionClient = { id: "openai", async decide() { throw new Error("network unavailable"); } };
  const result = await runTriage({ diff: diff(1), repo, cfg, client: failing });
  expect(result.shape).toBe("full");
  expect(result.fallback_reason).toBe("network unavailable");
  expect(result.selected.map(x => x.lane).sort()).toEqual([...lanes].sort());
});
test("guardrail-added correctness counts toward the three-lane compact limit", async () => {
  const three: DecisionClient = { ...client(), async decide(input) {
    const answer = await client(.01).decide(input);
    for (const lane of ["runtime", "contracts", "tests"]) answer.probabilities![lane] = .9;
    return answer;
  } };
  expect((await runTriage({ diff: diff(20), repo, cfg, client: three })).shape).toBe("focused");
});
test("docs-only skips code finders but retains docs-kb even at low probability", async () => {
  const docsRepo = { ...repo, lanes: { ...repo.lanes, "docs-kb": { triggers: ["**"], exclude: ["docs/**", "**/*.md"] } } };
  const result = await runTriage({ diff: diff(1).replaceAll("src/f0.go", "docs/readme.md"), repo: docsRepo, cfg, client: client(.01) });
  expect(result.shape).toBe("skip");
  expect(result.selected.map(x => x.lane)).toEqual(["docs-kb"]);
  expect(result.skipped.find(x => x.lane === "correctness")?.reason).toContain("nothing to review");
});
test("tests-only PR retains correctness and tests despite low probabilities", async () => {
  const result = await runTriage({ diff: diff(1).replaceAll("src/f0.go", "src/f0_test.go"), repo, cfg, client: client(.01) });
  expect(result.shape).toBe("compact");
  expect(result.selected.map(x => x.lane)).toEqual(["correctness", "tests"]);
});
test("size deepens without broadening; only large critical runs all triggered", async () => {
  const large = await runTriage({ diff: diff(40), repo, cfg, client: client(.01) });
  expect(large.shape).toBe("focused");
  expect(large.run_all_triggered).toBe(false);
  expect(large.selected.map(x => x.lane)).toEqual(["correctness"]);
  const boundary = await runTriage({ diff: diff(40, 50), repo, cfg, client: client(.01, .9) });
  expect(boundary.run_all_triggered).toBe(false);
  const critical = await runTriage({ diff: diff(41), repo, cfg, client: client(.01, .9) });
  expect(critical.shape).toBe("full");
  expect(critical.run_all_triggered).toBe(true);
  expect(critical.selected.map(x => x.lane).sort()).toEqual([...lanes].sort());
  const master = await runTriage({ diff: diff(31), repo, cfg, baseBranch: "master", client: client(.01) });
  expect(master.run_all_triggered).toBe(false);
  expect(master.shape).toBe("full");
  expect(master.ensemble).toBe("standard");
  expect(master.shape_reasons.join(" ")).toContain("master");
});
test("release PR is large ensemble and selects lanes by class", async () => {
  const result = await runTriage({
    diff: diff(5),
    repo,
    cfg,
    baseBranch: "master",
    headBranch: "develop",
    client: client(.01),
  });
  expect(result.is_release).toBe(true);
  expect(result.ensemble).toBe("large");
  expect(result.run_all_triggered).toBe(false);
  expect(result.shape).toBe("full");
  expect(result.selected.map(x => x.lane).sort()).toEqual([...lanes].sort());
});
test("TSX components retain accessibility review even when JSX is outside patch", async () => {
  const reactRepo: RepoConfig = { ...repo, pack: "react-ts", lanes: { correctness: { triggers: ["**"] }, "a11y-ux": { triggers: ["**"] } } };
  const result = await runTriage({ diff: diff(1).replaceAll("src/f0.go", "src/components/Button.tsx"), repo: reactRepo, cfg, client: client(.01) });
  expect(result.selected.map(x => x.lane)).toEqual(["correctness", "a11y-ux"]);
  expect(result.shape_reasons.join(" ")).toContain("a11y-ux");
});
test("facts count actual added and removed lines, not hunk context", async () => {
  const patch = "diff --git a/src/a.go b/src/a.go\n--- a/src/a.go\n+++ b/src/a.go\n@@ -1,3 +1,3 @@\n context\n-old\n+new\n context\n";
  const result = await runTriage({ diff: patch, repo, cfg, title: "fix: update", baseBranch: "develop", client: client(.01) });
  expect(result.facts.changed_lines).toEqual({ code: 2, tests: 0, docs: 0, generated: 0, lockfile: 0 });
  expect(result.facts.files).toEqual({ code: 1, tests: 0, docs: 0, generated: 0, lockfile: 0 });
  expect(result.facts.conventional_type).toBe("fix");
  expect(result.facts.mechanical_p).toBe(.01);
  expect(result.facts.critical_behavior_p).toBe(.01);
  expect(result.shape_reasons.join(" ")).toContain("compact thresholds");
});

function edits(added: number, removed: number): string {
  return `diff --git a/src/a.go b/src/a.go\n--- a/src/a.go\n+++ b/src/a.go\n@@ -1,${removed} +1,${added} @@\n${"-old\n".repeat(removed)}${"+new\n".repeat(added)}`;
}
function mechanical(p: number, critical = .01): DecisionClient {
  return { ...client(), async decide(input) {
    const answer = await client(.01, critical).decide(input);
    answer.probabilities!.mechanical = p;
    return answer;
  } };
}
test("weighted deletion size preserves raw facts and compact boundary", async () => {
  const at = await runTriage({ diff: edits(100, 800), repo, cfg, client: client(.01) });
  expect(at.shape).toBe("compact");
  expect(at.facts.changed_lines.code).toBe(900);
  expect(at.facts.added_lines.code).toBe(100);
  expect(at.facts.removed_lines.code).toBe(800);
  expect(at.facts.weighted_code_lines).toBe(300);
  // Keep deletion share below the deletion shortcut to exercise size itself.
  const boundary = await runTriage({ diff: edits(200, 400), repo, cfg, client: client(.01) });
  expect(boundary.shape).toBe("compact");
  expect((await runTriage({ diff: edits(200, 401), repo, cfg, client: client(.01) })).shape).toBe("focused");
});
test("mechanical and whole-diff deletion shortcuts are inclusive regardless of size", async () => {
  expect((await runTriage({ diff: diff(41, 60), repo, cfg, client: mechanical(.699), baseBranch: "master" })).shape).toBe("full");
  expect((await runTriage({ diff: diff(41, 60), repo, cfg, client: mechanical(.7), baseBranch: "master" })).shape).toBe("compact");
  const at = await runTriage({ diff: edits(400, 1600), repo, cfg, client: client(.01) });
  expect(at.shape).toBe("compact");
  expect(at.facts.deletion_ratio).toBe(.8);
  expect((await runTriage({ diff: edits(401, 1600), repo, cfg, client: client(.01) })).shape).toBe("focused");
  expect((await runTriage({ diff: edits(2, 942), repo, cfg, client: client(.01) })).shape).toBe("compact");
});
test("critical boundary adds security and supported docs even without a docs trigger", async () => {
  const withDocs = { ...repo, lanes: { ...repo.lanes, "docs-kb": { triggers: ["docs/**"] } } };
  const below = await runTriage({ diff: diff(1), repo: withDocs, cfg, client: mechanical(.7, .899) });
  expect(below.shape).toBe("compact");
  expect(below.selected.map(x => x.lane)).toEqual(["correctness"]);
  const at = await runTriage({ diff: diff(1), repo: withDocs, cfg, client: mechanical(.7, .9) });
  expect(at.shape).toBe("compact");
  expect(at.selected.map(x => x.lane)).toEqual(["correctness", "security", "docs-kb"]);
});
test("mechanical and deletion compact retain security checklists; explicit full wins", async () => {
  const sensitive = await runTriage({ diff: diff(41, 60, "auth"), repo, cfg, client: mechanical(.7) });
  expect(sensitive.shape).toBe("compact");
  expect(sensitive.selected.map(x => x.lane)).toContain("security");
  const critical = await runTriage({ diff: diff(41, 60), repo, cfg, client: mechanical(.7, .9) });
  expect(critical.shape).toBe("compact");
  expect(critical.selected.map(x => x.lane)).toContain("security");
  expect((await runTriage({ diff: edits(2, 942), repo, cfg, client: mechanical(.7), forceFull: true })).shape).toBe("full");
});
test("TSX accessibility is a lane floor, not a depth floor below critical threshold", async () => {
  const reactRepo: RepoConfig = { ...repo, pack: "react-ts", lanes: { correctness: { triggers: ["**"] }, "a11y-ux": { triggers: ["**"] } } };
  const result = await runTriage({ diff: diff(1, 259).replaceAll("src/f0.go", "src/Button.tsx"), repo: reactRepo, cfg, client: mechanical(.01, .77) });
  expect(result.shape).toBe("compact");
  expect(result.selected.map(x => x.lane)).toEqual(["correctness", "a11y-ux"]);
});
test("focused and full hygiene floor applies at depth boundary but not compact", async () => {
  const withHygiene = { ...repo, lanes: { ...repo.lanes, hygiene: { triggers: ["**/*.go"] } } };
  const compact = await runTriage({ diff: edits(200, 400), repo: withHygiene, cfg, client: client(.01) });
  expect(compact.shape).toBe("compact");
  expect(compact.selected.map(x => x.lane)).not.toContain("hygiene");
  const focused = await runTriage({ diff: edits(200, 401), repo: withHygiene, cfg, client: client(.01) });
  expect(focused.shape).toBe("focused");
  expect(focused.selected.map(x => x.lane)).toContain("hygiene");
  const full = await runTriage({ diff: edits(200, 400), repo: withHygiene, cfg, client: client(.01), forceFull: true });
  expect(full.shape).toBe("full");
  expect(full.selected.map(x => x.lane)).toContain("hygiene");
  const unsupported = await runTriage({ diff: edits(200, 401), repo, cfg, client: client(.01) });
  expect(unsupported.selected.map(x => x.lane)).not.toContain("hygiene");
  const docsFull = await runTriage({
    diff: "diff --git a/docs/a.md b/docs/a.md\n--- a/docs/a.md\n+++ b/docs/a.md\n@@ -0,0 +1,1 @@\n+x\n",
    repo: withHygiene, cfg, client: client(.01), forceFull: true,
  });
  expect(docsFull.shape).toBe("full");
  expect(docsFull.selected.map(x => x.lane)).not.toContain("hygiene");
});
test("deletion ratio security compact boundary preserves sensitive review", async () => {
  const below = await runTriage({ diff: edits(401, 1600).replaceAll("src/a.go", "auth/a.go"), repo, cfg, client: mechanical(.699) });
  expect(below.shape).toBe("focused");
  const at = await runTriage({ diff: edits(400, 1600).replaceAll("src/a.go", "auth/a.go"), repo, cfg, client: mechanical(.699) });
  expect(at.shape).toBe("compact");
  expect(at.selected.map(x => x.lane)).toContain("security");
  expect(at.shape_reasons.join(" ")).toContain("security required in mechanical compact checklist");
});

test("kits-only YAML selects other-code and does not force Go correctness", async () => {
  const kitsRepo: RepoConfig = {
    ...repo,
    lanes: {
      correctness: { triggers: ["**/*.go"] },
      "other-code": { triggers: ["**/*.yaml", "**/*.yml", "**/*.json"] },
      hygiene: { triggers: ["**/*.go"] },
    },
  };
  const patch = "diff --git a/.tooling/kits/manifest.yaml b/.tooling/kits/manifest.yaml\n--- a/.tooling/kits/manifest.yaml\n+++ b/.tooling/kits/manifest.yaml\n@@ -0,0 +1,1 @@\n+name: kit\n";
  const result = await runTriage({ diff: patch, repo: kitsRepo, cfg, client: client(.01) });
  expect(result.selected.map(x => x.lane)).toEqual(["other-code"]);
  expect(result.selected.map(x => x.lane)).not.toContain("correctness");
  expect(result.selected.map(x => x.lane)).not.toContain("hygiene");
});
