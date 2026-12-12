import { expect, test } from "bun:test";
import { route } from "./index.ts";
import type { DecisionClient } from "./types.ts";

test("decision requests preserve patch starts, separators and budget boundaries", async () => {
  for (const budget of [3, 4, 7, 8, 20]) {
    const patches: string[] = [];
    const client: DecisionClient = { id: "jev", async decide(input) {
      patches.push(input.patch);
      return { tags: [], confidence: 0.9, frontier: false, usage: { input_tokens: 0, output_tokens: 0 } };
    } };
    await route({ files: [
      { path: "pkg/a.go", added: 40, removed: 0, patch: "abc" },
      { path: "pkg/b.go", added: 40, removed: 0, patch: "def" },
      { path: "pkg/c.go", added: 40, removed: 0, patch: "ghi" },
    ], lanes: ["a"] }, { client, patchBudget: budget });
    expect(patches).toEqual(["abc\ndef\nghi".slice(0, budget)]);
  }
});

test("fallback is conservative without requesting frontier, and confident decisions retain confidence", async () => {
  const input = { files: [{ path: "pkg/util.go", added: 40, removed: 0 }], lanes: ["a", "b"] };
  const fallback = await route(input, { decide: "none" });
  expect(fallback.clusters[0]).toMatchObject({ frontier: false, lanes: ["a", "b"], decided_by: "fallback-all" });
  for (const frontier of [false, true]) {
    const client: DecisionClient = { id: "jev", async decide() {
      return { tags: [], confidence: 0.9, frontier, usage: { input_tokens: 0, output_tokens: 0 } };
    } };
    const plan = await route(input, { client });
    expect(plan.clusters[0]).toMatchObject({ confidence: 0.9, frontier, decided_by: "jev" });
  }
});

test("selected provider decisions become attributed routing results", async () => {
  for (const decide of ["jev", "mercury", "openai"] as const) {
    const plan = await route({ files: [{ path: "pkg/a.go", added: 40, removed: 0 }], lanes: ["a"] }, {
      decide, env: { FLUX_REVIEW_TYPESAFE_API_KEY: "test", FLUX_REVIEW_OPENAI_DECISIONS_API_KEY: "test", FLUX_REVIEW_MERCURY_API_KEY: "test" },
      fetch: async (_url, init) => {
        const request = JSON.parse(String(init?.body));
        const answers = Array.isArray(request.questions)
          ? request.questions.map((q: { name: string }) => ({ name: q.name, type: "predicate", probability: 0.01 }))
          : Object.fromEntries(Object.keys(request.questions).map(key => [key, { type: "noul", noul: 0.01 }]));
        return new Response(JSON.stringify({ answers, usage: { input_tokens: 1, output_tokens: 0 } }));
      },
    });
    expect(plan.clusters[0]).toMatchObject({ decided_by: decide, confidence: 0.99, frontier: false });
  }
});

test("mixed rules and model results have stable ascending cluster order", async () => {
  const client: DecisionClient = { id: "jev", async decide() {
    return { tags: [], confidence: 0.9, frontier: false, usage: { input_tokens: 0, output_tokens: 0 } };
  } };
  for (const paths of [["z/a.md", "a/a.go", "m/a.md", "b/a.go"], ["b/a.go", "m/a.md", "a/a.go", "z/a.md"]]) {
    const plan = await route({ files: paths.map(path => ({ path, added: 40, removed: 0 })), lanes: ["a"] }, { client });
    const ids = plan.clusters.map(c => c.id);
    expect(ids).toEqual([...ids].sort());
    expect(plan.clusters.map(c => c.files[0]).sort()).toEqual([...paths].sort());
  }
});
