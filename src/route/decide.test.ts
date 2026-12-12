import { describe, expect, test } from "bun:test";
import { JEV_URL, MERCURY_URL, OPENAI_URL, createJevClient, createMercuryClient, createOpenAIClient } from "./clients.ts";
import { route } from "./index.ts";
import { loadRouteRules, parseRouteRules } from "./rules.ts";
import {
  DEFAULT_LANES,
  RISK_TAGS,
  type DecideInput,
  type DecideOutput,
  type DecisionClient,
  type RouteFile,
  type RouteFetch,
  type RouteStats,
} from "./types.ts";

const LANES = [...DEFAULT_LANES];
const GO_REPO = { name: "acme/example-service", pack: "go" as const };

function f(path: string, added = 40, removed = 0): RouteFile {
  return { path, added, removed };
}

function mockClient(
  id: DecisionClient["id"],
  impl: DecideOutput | ((input: DecideInput) => Promise<DecideOutput> | DecideOutput),
): DecisionClient {
  return {
    id,
    async decide(input) {
      return typeof impl === "function" ? impl(input) : impl;
    },
  };
}
function noulAnswers(over: Record<string, number> = {}): Record<string, { type: "noul"; noul: number }> {
  const answers: Record<string, { type: "noul"; noul: number }> = {
    frontier: { type: "noul", noul: 0.1 },
  };
  for (const tag of RISK_TAGS) answers[`tag_${tag}`] = { type: "noul", noul: 0.05 };
  for (const [k, v] of Object.entries(over)) {
    if (k === "frontier") answers.frontier = { type: "noul", noul: v };
    else answers[`tag_${k}`] = { type: "noul", noul: v };
  }
  return answers;
}

describe("low-confidence fallback", () => {
  test("confidence 0.59 runs every lane; 0.6 keeps the decision", async () => {
    const rules = await loadRouteRules(GO_REPO);
    const files = [f("pkg/util.go")];
    const low = await route(
      { files, lanes: LANES },
      {
        rules,
        client: mockClient("jev", {
          tags: ["sql"],
          frontier: false,
          confidence: 0.59,
          usage: { input_tokens: 10, output_tokens: 0 },
        }),
      },
    );
    expect(low.clusters).toHaveLength(1);
    expect(low.clusters[0]!.decided_by).toBe("fallback-all");
    expect(low.clusters[0]!.lanes).toEqual(LANES);
    expect(low.clusters[0]!.skipped).toEqual([]);
    expect(low.clusters[0]!.confidence).toBe(0.59);

    const ok = await route(
      { files, lanes: LANES },
      {
        rules,
        client: mockClient("jev", {
          tags: ["sql"],
          frontier: false,
          confidence: 0.6,
          usage: { input_tokens: 10, output_tokens: 0 },
        }),
      },
    );
    expect(ok.clusters[0]!.decided_by).toBe("jev");
    expect(ok.clusters[0]!.tags).toEqual(["sql"]);
    expect(ok.clusters[0]!.lanes).toContain("sql-data");
    expect(ok.clusters[0]!.lanes.includes("deploy")).toBe(false);
    expect(ok.clusters[0]!.skipped.some(s => s.lane === "deploy" && s.reason.length > 0)).toBe(true);
  });

  test("client throw falls back to every lane", async () => {
    const rules = await loadRouteRules(GO_REPO);
    const files = [f("pkg/util.go")];
    const stats: RouteStats = { calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, errors: 0 };
    const thrown = await route(
      { files, lanes: LANES },
      {
        rules,
        stats,
        client: mockClient("openai", async () => {
          throw new Error("boom");
        }),
      },
    );
    expect(thrown.clusters[0]!.decided_by).toBe("fallback-all");
    expect(thrown.clusters[0]!.lanes).toEqual(LANES);
    expect(stats.errors).toBe(1);
  });

  test("tagged clusters stay on rules and never call the client", async () => {
    const rules = await loadRouteRules(GO_REPO);
    let calls = 0;
    const plan = await route(
      { files: [f("docs/a.md")], lanes: LANES },
      {
        rules,
        client: mockClient("jev", () => {
          calls += 1;
          return { tags: [], frontier: false, confidence: 1, usage: { input_tokens: 0, output_tokens: 0 } };
        }),
      },
    );
    expect(calls).toBe(0);
    expect(plan.clusters[0]!.decided_by).toBe("rules");
    expect(plan.clusters[0]!.lanes).toEqual(["docs-kb"]);
  });
});

describe("HTTP clients", () => {
  test("Jev posts System One noul questions and maps 0.5 as present", async () => {
    const seen: { url: string; body: unknown }[] = [];
    const fetchImpl: RouteFetch = async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(
        JSON.stringify({
          model: "jev-1.14.0",
          answers: noulAnswers({ sql: 0.5, auth: 0.49, frontier: 0.9 }),
          usage: { input_tokens: 100, output_tokens: 0 },
        }),
        { status: 200 },
      );
    };
    const client = createJevClient({ apiKey: "test-key", fetch: fetchImpl });
    const out = await client.decide({
      id: "pkg",
      files: [{ path: "pkg/a.go", added: 4, removed: 0 }],
      patch: "+x",
      tags: RISK_TAGS,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(JEV_URL);
    const body = seen[0]!.body as { model: string; questions: Record<string, { type: string }> };
    expect(body.model).toBe("jev-latest");
    expect(body.questions.tag_sql?.type).toBe("noul");
    expect(body.questions.frontier?.type).toBe("noul");
    expect(out.tags).toEqual(["sql"]);
    expect(out.frontier).toBe(true);
    expect(out.confidence).toBe(0.5);
    expect(out.usage.input_tokens).toBe(100);
  });

  test("OpenAI posts predicate questions and refusals fail the call", async () => {
    const seen: { url: string; body: unknown }[] = [];
    const fetchImpl: RouteFetch = async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      const body = seen[0]!.body as { questions: { name: string }[] };
      const answers = body.questions.map(q =>
        q.name === "tag_sql"
          ? { type: "refusal", name: q.name }
          : { type: "predicate", name: q.name, probability: 0.1 },
      );
      return new Response(JSON.stringify({ answers, usage: { input_tokens: 20 } }), { status: 200 });
    };
    const client = createOpenAIClient({ apiKey: "test-key", fetch: fetchImpl });
    expect(seen[0] === undefined).toBe(true);
    await expect(
      client.decide({
        id: "pkg",
        files: [{ path: "pkg/a.go", added: 4, removed: 0 }],
        patch: "+x",
        tags: RISK_TAGS,
      }),
    ).rejects.toThrow(/refused/);
    expect(seen[0]!.url).toBe(OPENAI_URL);
    const req = seen[0]!.body as { model: string; input: string; questions: { type: string }[] };
    expect(req.model).toBe("gpt-6-luna");
    expect(typeof req.input).toBe("string");
    expect(req.questions.every(q => q.type === "predicate")).toBe(true);
  });

  test("OpenAI predicate 0.5 tags the lane and missing noul fails", async () => {
    const fetchOk: RouteFetch = async (_url, init) => {
      const req = JSON.parse(String(init?.body)) as { questions: { name: string }[] };
      return new Response(
        JSON.stringify({
          answers: req.questions.map(q => ({
            type: "predicate",
            name: q.name,
            probability: q.name === "tag_sql" ? 0.5 : 0.05,
          })),
          usage: { input_tokens: 8 },
        }),
        { status: 200 },
      );
    };
    const ok = await createOpenAIClient({ apiKey: "k", fetch: fetchOk }).decide({
      id: "pkg",
      files: [{ path: "pkg/a.go", added: 4, removed: 0 }],
      patch: "+x",
      tags: RISK_TAGS,
    });
    expect(ok.tags).toEqual(["sql"]);
    expect(ok.confidence).toBeGreaterThanOrEqual(0.5);

    const fetchBad: RouteFetch = async () =>
      new Response(JSON.stringify({ answers: [], usage: { input_tokens: 1 } }), { status: 200 });
    await expect(
      createOpenAIClient({ apiKey: "k", fetch: fetchBad }).decide({
        id: "pkg",
        files: [{ path: "pkg/a.go", added: 4, removed: 0 }],
        patch: "+x",
        tags: RISK_TAGS,
      }),
    ).rejects.toThrow(/missing noul/);
  });

  test("Mercury posts noul questions to Inception Decide", async () => {
    const seen: { url: string; body: unknown }[] = [];
    const fetchImpl: RouteFetch = async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(
        JSON.stringify({
          model: "mercury-decide",
          answers: noulAnswers({ sql: 0.5, auth: 0.49, frontier: 0.9 }),
          usage: { input_tokens: 80, output_tokens: 1 },
        }),
        { status: 200 },
      );
    };
    const client = createMercuryClient({ apiKey: "test-key", fetch: fetchImpl });
    const out = await client.decide({
      id: "pkg",
      files: [{ path: "pkg/a.go", added: 4, removed: 0 }],
      patch: "+x",
      tags: RISK_TAGS,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(MERCURY_URL);
    const body = seen[0]!.body as { model: string; questions: Record<string, { type: string }> };
    expect(body.model).toBe("mercury-decide");
    expect(body.questions.tag_sql?.type).toBe("noul");
    expect(body.questions.frontier?.type).toBe("noul");
    expect(out.tags).toEqual(["sql"]);
    expect(out.frontier).toBe(true);
    expect(out.confidence).toBe(0.5);
    expect(out.usage.input_tokens).toBe(80);
  });
});

describe("criticality", () => {
  test("every cluster is scored once: untagged with the tag questions, rules clusters score-only; gate is >=", async () => {
    const rules = { ...(await loadRouteRules(GO_REPO)), criticality_gate: { openai: 0.55 } };
    const seen: DecideInput[] = [];
    const stats: RouteStats = { calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, errors: 0 };
    const plan = await route(
      { files: [f("docs/a.md"), f("pkg/util.go")], lanes: LANES },
      {
        rules,
        stats,
        criticality: true,
        client: mockClient("openai", input => {
          seen.push(input);
          const docs = input.id === "docs";
          return {
            tags: docs ? [] : ["sql"],
            frontier: false,
            confidence: docs ? 1 : 0.9,
            usage: { input_tokens: 10, output_tokens: 0 },
            criticality: { level: "medium", p: docs ? 0.55 : 0.54 },
          };
        }),
      },
    );
    expect(stats.calls).toBe(2);
    const docsIn = seen.find(s => s.id === "docs")!;
    expect(docsIn.tags).toEqual([]);
    expect(docsIn.criticality).toBe(true);
    const pkgIn = seen.find(s => s.id === "pkg")!;
    expect(pkgIn.tags).toEqual(rules.tags.map(t => t.name));
    expect(pkgIn.criticality).toBe(true);

    const docs = plan.clusters.find(c => c.id === "docs")!;
    expect(docs.decided_by).toBe("rules");
    expect(docs.lanes).toEqual(["docs-kb"]);
    expect(docs.criticality).toBe("medium");
    expect(docs.criticality_p).toBe(0.55);
    expect(docs.criticality_by).toBe("openai");
    expect(docs.critical_finder).toBe(true);

    const pkg = plan.clusters.find(c => c.id === "pkg")!;
    expect(pkg.decided_by).toBe("openai");
    expect(pkg.tags).toEqual(["sql"]);
    expect(pkg.criticality_p).toBe(0.54);
    expect(pkg.critical_finder).toBe(false);
  });

  test("a failed score-only call keeps the rules lanes and fails open; so does a client with no gate", async () => {
    const rules = { ...(await loadRouteRules(GO_REPO)), criticality_gate: { openai: 0.55 } };
    const stats: RouteStats = { calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, errors: 0 };
    const failed = await route(
      { files: [f("docs/a.md")], lanes: LANES },
      {
        rules,
        stats,
        criticality: true,
        client: mockClient("openai", async () => {
          throw new Error("boom");
        }),
      },
    );
    expect(stats.errors).toBe(1);
    expect(failed.clusters[0]!.decided_by).toBe("rules");
    expect(failed.clusters[0]!.lanes).toEqual(["docs-kb"]);
    expect(failed.clusters[0]!.criticality).toBeUndefined();
    expect(failed.clusters[0]!.critical_finder).toBe(true);

    const ungated = await route(
      { files: [f("docs/a.md")], lanes: LANES },
      {
        rules,
        criticality: true,
        client: mockClient("mercury", {
          tags: [],
          frontier: false,
          confidence: 1,
          usage: { input_tokens: 1, output_tokens: 0 },
          criticality: { level: "low", p: 0 },
        }),
      },
    );
    expect(ungated.clusters[0]!.criticality).toBe("low");
    expect(ungated.clusters[0]!.critical_finder).toBe(true);
  });

  test("System One clients send a 4-level score question and map the weighted index", async () => {
    const bodies: { questions: Record<string, { type: string; criteria?: string[] }> }[] = [];
    let score: unknown = 1.49;
    const fetchImpl: RouteFetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      const answers = { criticality: { type: "score", score, confidence: 0.8 } };
      return new Response(JSON.stringify({ answers, usage: { input_tokens: 5, output_tokens: 1 } }), { status: 200 });
    };
    const input: DecideInput = {
      id: "pkg",
      files: [{ path: "pkg/a.go", added: 4, removed: 0 }],
      patch: "+x",
      tags: [],
      criticality: true,
    };
    for (const client of [createMercuryClient({ apiKey: "k", fetch: fetchImpl }), createJevClient({ apiKey: "k", fetch: fetchImpl })]) {
      score = 1.49;
      const out = await client.decide(input);
      const q = bodies.at(-1)!.questions;
      expect(Object.keys(q)).toEqual(["criticality"]);
      expect(q.criticality!.type).toBe("score");
      expect(q.criticality!.criteria).toHaveLength(4);
      expect(out.criticality!.level).toBe("medium");
      expect(out.criticality!.p).toBeCloseTo(1.49 / 3, 10);
      expect(out.criticality!.confidence).toBe(0.8);
      expect(out.tags).toEqual([]);

      score = 3.4;
      const clamped = await client.decide(input);
      expect(clamped.criticality!.level).toBe("critical");
      expect(clamped.criticality!.p).toBe(1);

      score = "high";
      await expect(client.decide(input)).rejects.toThrow(/criticality/);
    }
  });

  test("OpenAI sends a score question with labelled levels and reads the score answer", async () => {
    let body: { questions: { type: string; levels?: { label: string; description: string }[] }[] } | undefined;
    const fetchImpl: RouteFetch = async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          answers: [{ type: "score", name: "criticality", score: 1.6, confidence: 0.9 }],
          usage: { input_tokens: 5 },
        }),
        { status: 200 },
      );
    };
    const out = await createOpenAIClient({ apiKey: "k", fetch: fetchImpl }).decide({
      id: "pkg",
      files: [{ path: "pkg/a.go", added: 4, removed: 0 }],
      patch: "+x",
      tags: [],
      criticality: true,
    });
    expect(body!.questions).toHaveLength(1);
    expect(body!.questions[0]!.type).toBe("score");
    expect(body!.questions[0]!.levels!.map(l => l.label)).toEqual(["low", "medium", "high", "critical"]);
    expect(body!.questions[0]!.levels!.every(l => l.description.length > 0)).toBe(true);
    expect(out.criticality!.level).toBe("high");
    expect(out.criticality!.p).toBeCloseTo(1.6 / 3, 10);
  });

  test("criticality_gate rejects unknown clients and out-of-range thresholds", async () => {
    const base = Bun.YAML.parse(await Bun.file(new URL("../../packs/go/route-rules.yml", import.meta.url)).text()) as Record<string, unknown>;
    const parse = (gate: unknown) => parseRouteRules({ ...base, criticality_gate: gate });
    expect(parse({ openai: 0.55, jev: 1 }).criticality_gate).toEqual({ openai: 0.55, jev: 1 });
    expect(parse(undefined).criticality_gate).toEqual({});
    expect(() => parse({ gpt: 0.5 })).toThrow(/unknown client/);
    expect(() => parse({ openai: 1.2 })).toThrow(/\[0, 1\]/);
    expect(() => parse([0.5])).toThrow(/mapping/);
  });
});
