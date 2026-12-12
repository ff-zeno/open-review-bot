import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { costUsd, createJevClient, createMercuryClient, createOpenAIClient } from "./clients.ts";
import type { DecideInput, RouteFetch } from "./types.ts";

const input: DecideInput = { id: "cluster-a", files: [], patch: "", tags: ["auth"] };
const answer = (tag = 0.8, frontier = 0.9) => ({ answers: { tag_auth: { noul: tag }, frontier: { noul: frontier } } });
const response = (payload: unknown): Response => ({ ok: true, json: async () => payload }) as Response;
const jev = (payload: unknown) => createJevClient({ apiKey: "test", fetch: async () => response(payload) });
const openai = (payload: unknown) => createOpenAIClient({ apiKey: "test", fetch: async () => response(payload) });

describe("provider response behavior", () => {
  test("preserves confidence on both sides of the decision boundary", async () => {
    for (const [tag, frontier, confidence, tags, selected] of [
      [0.2, 0.9, 0.8, [], true], [0.55, 0.9, 0.55, ["auth"], true],
      [0.9, 0.45, 0.55, ["auth"], false], [0.9, 0.55, 0.55, ["auth"], true],
      [1, 1, 1, ["auth"], true], [0.9, 0.5, 0.5, ["auth"], true],
    ] as const) {
      expect(await jev(answer(tag, frontier)).decide(input)).toEqual({ tags: [...tags], frontier: selected, confidence, usage: { input_tokens: 0, output_tokens: 0 } });
    }
  });
  test("empty tag requests have no frontier decision", async () => {
    expect(await jev({ answers: {} }).decide({ ...input, tags: [] })).toEqual({ tags: [], frontier: false, confidence: 1, usage: { input_tokens: 0, output_tokens: 0 } });
  });
  test("usage aliases, invalid usage and missing counters normalize independently", async () => {
    for (const [usage, expected] of [
      [null, { input_tokens: 0, output_tokens: 0 }], [[], { input_tokens: 0, output_tokens: 0 }],
      ["bad", { input_tokens: 0, output_tokens: 0 }], [{}, { input_tokens: 0, output_tokens: 0 }],
      [{ prompt_tokens: 12, completion_tokens: 7 }, { input_tokens: 12, output_tokens: 7 }],
      [{ input_tokens: "12", output_tokens: Infinity }, { input_tokens: 0, output_tokens: 0 }],
      [{ input_tokens: 0, output_tokens: 3, prompt_tokens: 99 }, { input_tokens: 0, output_tokens: 3 }],
    ] as const) expect((await jev({ ...answer(), usage }).decide(input)).usage).toEqual(expected);
  });
  test("criticality clamps low scores and excludes invalid confidence", async () => {
    for (const score of [-2, 0]) expect((await jev({ ...answer(), answers: { ...answer().answers, criticality: { score, confidence: "bad" } } }).decide({ ...input, criticality: true })).criticality).toEqual({ level: "low", p: 0 });
  });
  test("invalid criticality answers fail explicitly", async () => {
    for (const criticality of [null, undefined, [], "bad", {}, { score: null }, { score: "1" }, { score: Infinity }]) {
      await expect(jev({ answers: { ...answer().answers, criticality } }).decide({ ...input, criticality: true })).rejects.toThrow();
    }
  });
  test("malformed System One envelopes are rejected", async () => {
    for (const payload of [null, undefined, [], "bad", {}, { answers: null }, { answers: [] }, { answers: "bad" }]) await expect(jev(payload).decide(input)).rejects.toThrow();
  });
  test("invalid tag and frontier probabilities are not accepted", async () => {
    for (const invalid of [null, undefined, [], "bad", {}, { noul: null }, { noul: "0.8" }, { noul: Infinity }]) {
      await expect(jev({ answers: { ...answer().answers, tag_auth: invalid } }).decide(input)).rejects.toThrow();
      await expect(jev({ answers: { ...answer().answers, frontier: invalid } }).decide(input)).rejects.toThrow();
    }
  });
  test("Mercury uses the same probability and usage contract", async () => {
    const client = createMercuryClient({ apiKey: "test", fetch: async () => response({ ...answer(0.1, 0.8), usage: { input_tokens: 5, output_tokens: 2 } }) });
    expect(await client.decide(input)).toEqual({ tags: [], frontier: true, confidence: 0.8, usage: { input_tokens: 5, output_tokens: 2 } });
  });
  test("OpenAI ignores unrelated malformed entries without corrupting valid answers", async () => {
    const answers = [null, undefined, [], "bad", {}, { name: 7 }, { name: "tag_auth", probability: 0.1 }, { name: "tag_auth", type: "score", probability: 0.1 }, { name: "tag_auth", type: "predicate" }, { name: "tag_auth", type: "predicate", probability: 0.8 }, { name: "frontier", type: "predicate", probability: 0.9 }, { name: "other", type: "score", score: 3 }, { name: "criticality", type: "score", score: 0, confidence: 0.7 }, { name: "other", type: "predicate", probability: 0.8 }];
    const out = await openai({ answers }).decide({ ...input, criticality: true });
    expect(out.tags).toEqual(["auth"]);
    expect(out.criticality).toEqual({ level: "low", p: 0, confidence: 0.7 });
  });
  test("OpenAI rejects invalid envelopes and refusal answers", async () => {
    for (const payload of [null, undefined, [], "bad", {}, { answers: {} }, { answers: null }]) await expect(openai(payload).decide(input)).rejects.toThrow();
    await expect(openai({ answers: [{ name: "tag_auth", type: "refusal" }] }).decide(input)).rejects.toThrow();
  });
});

describe("transport failures", () => {
  let restoreSleep = () => {};
  beforeEach(() => {
    const sleep = spyOn(Bun, "sleep").mockResolvedValue(undefined);
    restoreSleep = () => sleep.mockRestore();
  });
  afterEach(() => { restoreSleep(); });
  for (const status of [408, 429, 500]) test(`recovers from HTTP ${status}`, async () => {
    let calls = 0;
    const fetch: RouteFetch = async () => ++calls <= 2 ? new Response("retry", { status }) : response(answer());
    expect((await createJevClient({ apiKey: "test", fetch }).decide(input)).tags).toEqual(["auth"]);
  });
  for (const status of [400, 407, 409, 428, 430, 499]) test(`does not retry permanent HTTP ${status}`, async () => {
    let calls = 0;
    const fetch: RouteFetch = async () => ++calls === 1 ? new Response("permanent", { status }) : response(answer());
    await expect(createJevClient({ apiKey: "test", fetch }).decide(input)).rejects.toThrow();
    expect(calls).toBe(1);
  });
  test("recovers from repeated network errors", async () => {
    let calls = 0;
    const fetch: RouteFetch = async () => { if (++calls <= 2) throw "offline"; return response(answer()); };
    expect((await createJevClient({ apiKey: "test", fetch }).decide(input)).frontier).toBe(true);
  });
  test("exhausted network errors reject", async () => {
    await expect(createJevClient({ apiKey: "test", fetch: async () => { throw "offline"; } }).decide(input)).rejects.toThrow();
  });
  test("exhausted HTTP errors reject", async () => {
    await expect(createJevClient({ apiKey: "test", fetch: async () => new Response("unavailable", { status: 503 }) }).decide(input)).rejects.toThrow();
  });
});

test("billing honors finite reported cost and otherwise uses provider-specific input prices", () => {
  const usage = { input_tokens: 1000000, output_tokens: 999999 };
  for (const id of ["jev", "openai", "mercury"] as const) {
    expect(costUsd(id, usage, 0)).toBe(0);
    expect(costUsd(id, usage, 1.23)).toBe(1.23);
    expect(costUsd(id, usage, NaN)).toBe(costUsd(id, usage));
    expect(costUsd(id, usage, Infinity)).toBe(costUsd(id, usage));
  }
  expect(costUsd("jev", usage)).toBeGreaterThan(0);
  expect(costUsd("openai", usage)).not.toBe(costUsd("jev", usage));
  expect(costUsd("mercury", usage)).not.toBe(costUsd("openai", usage));
});

test("OpenAI wrong-type answers cannot overwrite valid predicate or criticality results", async () => {
  for (const extra of [
    { name: "tag_auth", probability: 0.1 },
    { name: "tag_auth", type: "score", probability: 0.1 },
    { name: "other", type: "score", score: 3 },
    { name: "criticality", type: "predicate", score: 3 },
  ]) {
    const out = await openai({ answers: [
      { name: "tag_auth", type: "predicate", probability: 0.8 },
      { name: "frontier", type: "predicate", probability: 0.9 },
      { name: "criticality", type: "score", score: 0 },
      extra,
    ] }).decide({ ...input, criticality: true });
    expect(out.tags).toEqual(["auth"]);
    expect(out.criticality).toEqual({ level: "low", p: 0 });
  }
});

test("decision clients prefer standard env vars and fall back to legacy names", async () => {
  const seenAuth: string[] = [];
  const capture: RouteFetch = async (url, init) => {
    seenAuth.push(String((init?.headers as Record<string, string> | undefined)?.Authorization ?? ""));
    return String(url).includes("openai.com")
      ? response({ answers: [{ name: "tag_auth", type: "predicate", probability: 0.8 }, { name: "frontier", type: "predicate", probability: 0.9 }] })
      : response(answer());
  };
  await createJevClient({ env: { JEV_API_KEY: "jev-1", TYPESAFE_API_KEY: "ts-1", FLUX_REVIEW_TYPESAFE_API_KEY: "fr-1" }, fetch: capture }).decide(input);
  await createJevClient({ env: { TYPESAFE_API_KEY: "ts-2", FLUX_REVIEW_TYPESAFE_API_KEY: "fr-2" }, fetch: capture }).decide(input);
  await createJevClient({ env: { FLUX_REVIEW_TYPESAFE_API_KEY: "fr-3" }, fetch: capture }).decide(input);
  expect(() => createJevClient({ env: {} })).toThrow("JEV_API_KEY is not set");

  await createOpenAIClient({ env: { OPENAI_API_KEY: "oa-1", OPENAI_DECISIONS_API_KEY: "oad-1", FLUX_REVIEW_OPENAI_DECISIONS_API_KEY: "fro-1" }, fetch: capture }).decide(input);
  await createOpenAIClient({ env: { OPENAI_API_KEY: "  ", OPENAI_DECISIONS_API_KEY: "oad-2", FLUX_REVIEW_OPENAI_DECISIONS_API_KEY: "fro-2" }, fetch: capture }).decide(input);
  await createOpenAIClient({ env: { FLUX_REVIEW_OPENAI_DECISIONS_API_KEY: "fro-3" }, fetch: capture }).decide(input);
  expect(() => createOpenAIClient({ env: {} })).toThrow("OPENAI_API_KEY is not set");

  await createMercuryClient({ env: { MERCURY_API_KEY: "m-1", FLUX_REVIEW_MERCURY_API_KEY: "frm-1" }, fetch: capture }).decide(input);
  await createMercuryClient({ env: { FLUX_REVIEW_MERCURY_API_KEY: "frm-2" }, fetch: capture }).decide(input);
  expect(() => createMercuryClient({ env: {} })).toThrow("MERCURY_API_KEY is not set");

  expect(seenAuth).toEqual(["Bearer jev-1", "Bearer ts-2", "Bearer fr-3", "Bearer oa-1", "Bearer oad-2", "Bearer fro-3", "Bearer m-1", "Bearer frm-2"]);
});
