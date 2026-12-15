import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LlmCall, LlmRequest, LlmResult } from "../llm/client.ts";
import { collectRunCost } from "../metrics/run-cost.ts";
import { acquireRunLock, MAX_RATE_LIMITED_CALLS, pool, rateLimitWaitMs, replayPassFromRaw, runPass, type FinderModel } from "./run.ts";
import type { FinderPass, Packet } from "./types.ts";

const spec: FinderModel = {
  slug: "t",
  label: "t",
  model: "m",
  thinking: "low",
  shuffle: false,
  price: { input: 0, output: 0, cacheRead: 0 },
};

const pass: FinderPass = { packet_id: "p0", lane: "correctness", cluster_ids: ["pkg"] };

describe("replayPassFromRaw", () => {
  test("skips complete parseable jsonl; reruns missing, empty, and unparseable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "finder-replay-"));
    try {
      expect(await replayPassFromRaw({ spec, pass, workDir: dir })).toBeNull();
      await Bun.write(join(dir, "p0~correctness.jsonl"), "\n");
      expect(await replayPassFromRaw({ spec, pass, workDir: dir })).toBeNull();
      await Bun.write(
        join(dir, "p0~correctness.jsonl"),
        `${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_end", content: "not json" } })}\n`,
      );
      expect(await replayPassFromRaw({ spec, pass, workDir: dir })).toBeNull();
      await Bun.write(
        join(dir, "p0~correctness.jsonl"),
        `${JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { input: 0, output: 0 }, errorMessage: "402 credits", stopReason: "error" } })}\n`,
      );
      const failed = await replayPassFromRaw({ spec, pass, workDir: dir });
      expect(failed?.error).toContain("402 credits");
      const body = JSON.stringify({
        findings: [
          {
            severity: "HIGH",
            file: "a.go",
            line: 1,
            title: "t",
            problem: "p",
            evidence: "keep",
            fix: "f",
            agent_prompt: "a",
          },
        ],
      });
      await Bun.write(
        join(dir, "p0~correctness.jsonl"),
        `${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_end", content: body } })}\n${JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { input: 9, output: 3 } } })}\n`,
      );
      const rec = await replayPassFromRaw({ spec, pass, workDir: dir });
      expect(rec?.result.findings).toHaveLength(1);
      expect(rec?.result.findings[0]!.evidence).toBe("keep");
      expect(rec?.usage?.input).toBe(9);
      await Bun.write(
        join(dir, "p0~correctness.jsonl"),
        `${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_end", content: body } })}\n${JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "prov", model: "other", usage: { input: 9, output: 3 } } })}\n`,
      );
      expect(await replayPassFromRaw({ spec, pass, workDir: dir })).toBeNull();
      expect(await replayPassFromRaw({ spec: { ...spec, model: "prov/other" }, pass, workDir: dir })).not.toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
const tmpDirs: string[] = [];
afterAll(async () => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });

const cluster = { id: "pkg", files: ["a.go"], lanes: ["correctness", "security"], tags: [], tokens: 1, compressed: { total_tokens: 1, dropped: [], files: [{ path: "a.go", status: "modified", risk: 1, tokens: 1, patch: "+x.Foo()" }] }, relmap: {}, hints: [] };
const packet = { id: "p0", tokens: 1, lanes: ["correctness", "security"], clusters: [cluster] } as unknown as Packet;
const good = JSON.stringify({ findings: [{ severity: "HIGH", file: "a.go", line: 1, title: "t", problem: "p", evidence: "x.Foo()", fix: "f", agent_prompt: "a" }] });

function result(over: Partial<LlmResult> = {}): LlmResult {
  return {
    provider: "fake", model: "m", text: good, stopReason: "stop", timedOut: false, stalled: false,
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } },
    startedAt: Date.now(), completedAt: Date.now(), ...over,
  };
}

async function runWith(answers: Partial<LlmResult>[], over: { lane?: string; dir?: string; deadlineMs?: number; model?: string; thinking?: string | null } = {}) {
  const dir = over.dir ?? await mkdtemp(join(tmpdir(), "finder-run-"));
  if (!over.dir) tmpDirs.push(dir);
  await Bun.write(join(dir, "prompts/correctness.md"), "Find correctness bugs");
  await Bun.write(join(dir, "prompts/security.md"), "Find security bugs");
  const reqs: LlmRequest[] = [];
  const call: LlmCall = async req => { reqs.push(req); return result(answers[Math.min(reqs.length - 1, answers.length - 1)]); };
  const p: FinderPass = { ...pass, lane: over.lane ?? "correctness" };
  const waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); };
  const rec = await runPass({ spec: { ...spec, model: over.model ?? "fake/m", thinking: over.thinking !== undefined ? over.thinking : spec.thinking }, packet, pass: p, promptDir: join(dir, "prompts"), workDir: join(dir, "work"), timeoutSec: 5, idleTimeoutSec: 1, call, sleep, deadlineMs: over.deadlineMs });
  return { rec, reqs, dir, waits };
}

describe("runPass", () => {
  test("lanes routed to different clusters of one packet send the same packet prefix and cache key", async () => {
    const dir = await mkdtemp(join(tmpdir(), "finder-shared-"));
    tmpDirs.push(dir);
    await Bun.write(join(dir, "prompts/correctness.md"), "Find correctness bugs");
    await Bun.write(join(dir, "prompts/security.md"), "Find security bugs");
    const docs = { ...cluster, id: "docs", files: ["README.md"], lanes: ["correctness"] };
    const mixed = { ...packet, clusters: [cluster, docs] } as unknown as Packet;
    const reqs: LlmRequest[] = [];
    const call: LlmCall = async req => { reqs.push(req); return result(); };
    const run = (lane: string, cluster_ids: string[]) => runPass({ spec: { ...spec, model: "fake/m" }, packet: mixed, pass: { packet_id: "p0", lane, cluster_ids }, promptDir: join(dir, "prompts"), workDir: join(dir, "work"), timeoutSec: 5, call });
    const all = await run("correctness", ["docs", "pkg"]);
    const some = await run("security", ["pkg"]);
    expect(reqs[1]!.prompt.packet).toBe(reqs[0]!.prompt.packet);
    expect(reqs[0]!.prompt.packet).toContain("README.md");
    expect(some.cacheKey).toBe(all.cacheKey);
    expect(reqs[1]!.prompt.suffix).toContain("Review only clusters pkg;");
    expect(reqs[0]!.prompt.suffix).not.toContain("Review only clusters");
  });

  test("a stalled attempt is retried once; two stalls become an error lane with both tries logged", async () => {
    const stall = { text: "", stopReason: "aborted" as const, timedOut: true, stalled: true };
    const { rec, reqs, dir } = await runWith([stall, stall]);
    expect(reqs).toHaveLength(2);
    expect(reqs[0]!.idleTimeoutMs).toBe(1000);
    expect(rec.error).toBe("finder error: no model output for 1s on fake/m (attempt 2)");
    const logs = (await readdir(join(dir, "work"))).sort();
    expect(logs.filter(f => f.endsWith(".timeout.jsonl"))).toHaveLength(2);
    expect(logs).not.toContain("p0~correctness.jsonl");
  });

  test("a stall then an answer succeeds; usage of both tries is billed and the answer is reused on resume", async () => {
    const { rec, reqs, dir } = await runWith([{ text: "", stopReason: "aborted", timedOut: true, stalled: true }, {}]);
    expect(reqs).toHaveLength(2);
    expect(rec.error).toBeUndefined();
    expect(rec.result.findings).toHaveLength(1);
    expect(rec.usage?.input).toBe(20);
    const again = await runWith([{ stopReason: "error", errorMessage: "should not be called" }], { dir });
    expect(again.reqs).toHaveLength(0);
    expect(again.rec.skipped).toBe(true);
  });

  const busy = (over: Partial<LlmResult> = {}): Partial<LlmResult> => ({ text: "", stopReason: "error", status: 429, errorMessage: "Number of concurrent requests has exceeded your organization's limit", ...over });

  test("three 429s then an answer succeed; retry-after is honoured, else backoff grows; the ordinary retry is untouched", async () => {
    const { rec, reqs, waits } = await runWith([busy({ retryAfterMs: 3000 }), busy(), busy(), { stopReason: "aborted", text: "", timedOut: true, stalled: true }, {}]);
    expect(reqs).toHaveLength(5);
    expect(rec.error).toBeUndefined();
    expect(rec.result.findings).toHaveLength(1);
    expect(waits[0]).toBe(3000);
    expect(waits[1]).toBeGreaterThanOrEqual(16_000);
    expect(waits[1]).toBeLessThanOrEqual(24_000);
    expect(waits[2]).toBeGreaterThanOrEqual(32_000);
    expect(waits[2]).toBeLessThanOrEqual(48_000);
    expect(waits).toHaveLength(3);
  });

  test("a pass that keeps getting 429 fails after the bound with a 429 reason; the refusal is not reused on resume", async () => {
    const { rec, reqs, waits, dir } = await runWith([busy()]);
    expect(reqs).toHaveLength(MAX_RATE_LIMITED_CALLS);
    expect(waits).toHaveLength(MAX_RATE_LIMITED_CALLS - 1);
    expect(rec.error).toMatch(/^finder error: 429 rate limited 5 times on fake\/m/);
    const again = await runWith([{}], { dir });
    expect(again.reqs).toHaveLength(1);
    expect(again.rec.error).toBeUndefined();
  });

  test("a 429 whose wait would pass the prepare deadline fails at once", async () => {
    const { rec, reqs, waits } = await runWith([busy({ retryAfterMs: 60_000 }), {}], { deadlineMs: Date.now() + 30_000 });
    expect(reqs).toHaveLength(1);
    expect(waits).toHaveLength(0);
    expect(rec.error).toMatch(/429 rate limited 1 times .*prepare deadline/);
  });

  test("backoff without retry-after doubles to a 2 minute cap; retry-after is capped too", () => {
    expect([1, 2, 3, 4, 5, 6].map(n => rateLimitWaitMs(n, undefined, () => 0.5))).toEqual([10_000, 20_000, 40_000, 80_000, 120_000, 120_000]);
    expect(rateLimitWaitMs(1, 500_000)).toBe(120_000);
  });

  test("Anthropic credit exhaustion fails the lane at once with a clear error", async () => {
    const { rec, reqs } = await runWith([{ text: "", stopReason: "error", status: 400, errorMessage: "400 Your credit balance is too low to access the Anthropic API." }]);
    expect(reqs).toHaveLength(1);
    expect(rec.error).toContain("credit balance is too low");
  });

  // case: RECIPE-002
  for (const model of ["claude-haiku-5-5", "claude-opus-5-5"]) {
    test(`${model} retries only confirmed depletion, records two bills separately and reuses the answer`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "finder-billing-"));
      tmpDirs.push(dir);
      await Bun.write(join(dir, "correctness.md"), "Find correctness bugs");
      const calls: string[] = [];
      const opts = {
        spec: { ...spec, model: `anthropic/${model}` }, packet, pass, promptDir: dir,
        workDir: join(dir, "finder-work", encodeURIComponent(`anthropic/${model}`)), idleTimeoutSec: 1,
        call: async (req: LlmRequest) => {
          calls.push(req.model);
          return result({ provider: "anthropic", model, status: model.includes("opus") ? 402 : 400, stopReason: "error", text: "", errorMessage: "Your credit balance is too low" });
        },
        onCreditExhaustion: async (req: LlmRequest) => {
          calls.push(`subscription:${req.model}`);
          return result({ provider: "claude-code", model });
        },
      };
      const rec = await runPass(opts);
      expect(rec.result.findings[0]?.file).toBe("a.go");
      expect(rec.usage?.cost?.total).toBe(0.01);
      expect((await runPass(opts)).skipped).toBe(true);
      expect(calls).toEqual([`anthropic/${model}`, `subscription:anthropic/${model}`]);
      const { sources } = await collectRunCost(dir);
      expect(sources.flatMap(s => s.provider_usage ?? []).map(d => [d.provider, d.cost_usd, d.subscription_cost_usd]).sort())
        .toEqual([["anthropic", 0.01, 0], ["claude-code", 0, 0.01]]);
    });
  }

  // case: RECIPE-002
  test("only an explicit rejection of the requested model can spend subscription quota", async () => {
    const dir = await mkdtemp(join(tmpdir(), "finder-auth-"));
    tmpDirs.push(dir);
    await Bun.write(join(dir, "correctness.md"), "Find correctness bugs");
    const model = "claude-opus-5-5";
    const rejected = { provider: "anthropic", model, status: 400, stopReason: "error" as const, text: "", errorMessage: "insufficient credit" };
    for (const [i, rejection] of [
      { ...rejected, model: "claude-sonnet-5-5" }, { ...rejected, stopReason: "stop" as const, text: good },
      { ...rejected, errorMessage: undefined }, { ...rejected, timedOut: true },
    ].entries()) {
      let retries = 0;
      await runPass({
        spec: { ...spec, model: `anthropic/${model}` }, packet, pass, promptDir: dir, workDir: join(dir, `failed-${i}`),
        idleTimeoutSec: 1, call: async () => result(rejection), onCreditExhaustion: async () => { retries++; return result(); },
      });
      expect(retries).toBe(0);
    }
    for (const errorMessage of ["insufficient credit", "credit depleted", "not enough credit"]) {
      let retries = 0;
      const rec = await runPass({
        spec: { ...spec, model: `anthropic/${model}` }, packet, pass, promptDir: dir, workDir: join(dir, errorMessage),
        idleTimeoutSec: 1, deadlineMs: Date.now() + 60000, call: async () => result({ ...rejected, errorMessage }),
        onCreditExhaustion: async () => {
          if (++retries > 1) throw new Error("subscription retry loop");
          return result(rejected);
        },
      });
      expect(rec.error).toContain("insufficient credit");
      expect(retries).toBe(1);
    }
  });

  // case: RECIPE-002
  test("non-credit failures, other providers and expired budgets cannot trigger subscription work", async () => {
    const dir = await mkdtemp(join(tmpdir(), "finder-credit-"));
    tmpDirs.push(dir);
    await Bun.write(join(dir, "correctness.md"), "Find correctness bugs");
    const model = "claude-opus-5-5";
    for (const [status, errorMessage, provider, expired] of [
      [402, "payment required", "anthropic", false], [401, "invalid key", "anthropic", false],
      [429, "rate limit", "anthropic", false], [503, "unavailable", "anthropic", false],
      [400, "insufficient credits", "other", false], [400, "insufficient credits", "anthropic", true],
      [400, "would exceed the monthly credit limit", "anthropic", false], [403, "insufficient credits", "anthropic", false],
      [400, "warning: low credits", "anthropic", false], [undefined, "network error", "anthropic", false],
    ] as const) {
      const rec = await runPass({
        spec: { ...spec, model: `${provider}/${model}` }, packet, pass, promptDir: dir,
        workDir: join(dir, errorMessage, provider), idleTimeoutSec: 1, deadlineMs: expired ? 0 : undefined,
        sleep: async () => {}, call: async () => result({ provider, model, status, errorMessage, stopReason: "error", text: "" }),
        onCreditExhaustion: async () => { throw new Error("unexpected subscription call"); },
      });
      expect(rec.error).toContain(errorMessage);
    }
  });

  test("non-Anthropic HTTP 402 attributes the actual provider and is not replayed on resume", async () => {
    const { rec, reqs, dir } = await runWith(
      [{ provider: "refuseless-flux", text: "", stopReason: "error", status: 402, errorMessage: "402 Balance too low for this request. Top up to continue." }],
      { model: "refuseless-flux/deepseek-v4.1-flash-fast" },
    );
    expect(reqs).toHaveLength(1);
    expect(rec.error).toContain("refuseless-flux credits/balance exhausted (HTTP 402)");
    expect(rec.error).not.toContain("Anthropic");
    const retried = await runWith([{ provider: "refuseless-flux" }], { dir, model: "refuseless-flux/deepseek-v4.1-flash-fast" });
    expect(retried.reqs).toHaveLength(1);
    expect(retried.rec.error).toBeUndefined();
  });

  test("output cap with no answer fails without retry at lowest effort and retries once at one effort step lower otherwise", async () => {
    const capped = await runWith([{ text: "", stopReason: "length", usage: { ...result().usage, output: 50 } }]);
    expect(capped.reqs).toHaveLength(1);
    expect(capped.rec.error).toMatch(/output cap reached \(50 tokens\) without an answer/);
    const downgraded = await runWith(
      [{ provider: "anthropic", text: "", stopReason: "length", usage: { ...result().usage, output: 64000 } }, { provider: "anthropic" }],
      { model: "anthropic/claude-haiku-5-5", thinking: "high" },
    );
    expect(downgraded.reqs.map(r => r.thinking)).toEqual(["high", "medium"]);
    expect(downgraded.rec.error).toBeUndefined();
    expect(downgraded.rec.thinking).toBe("medium");
    const kept = await runWith([{ stopReason: "length" }]);
    expect(kept.reqs).toHaveLength(1);
    expect(kept.rec.error).toBeUndefined();
    expect(kept.rec.result.findings).toHaveLength(1);
  });

  test("an unparseable answer is retried once and both tries feed run cost", async () => {
    const { rec, reqs, dir } = await runWith([{ text: "not json", provider: "refuseless-flux" }, { provider: "refuseless-flux" }]);
    expect(reqs).toHaveLength(2);
    expect(rec.error).toBeUndefined();
    const cost = await collectRunCost(dir);
    expect(cost.sources.reduce((s, src) => s + src.cost_usd, 0)).toBeCloseTo(0.02, 10);
  });

  test("lanes of one packet share system and packet text; only the suffix differs; logs carry the cache key", async () => {
    const a = await runWith([{}], { lane: "correctness" });
    const b = await runWith([{}], { lane: "security" });
    const [ra, rb] = [a.reqs[0]!, b.reqs[0]!];
    expect(ra.prompt.system).toBe(rb.prompt.system);
    expect(ra.prompt.packet).toBe(rb.prompt.packet);
    expect(ra.cacheKey).toBe(rb.cacheKey);
    expect(ra.prompt.suffix).not.toBe(rb.prompt.suffix);
    expect(ra.prompt.suffix).toContain("Find correctness bugs");
    expect(ra.prompt.system).not.toContain("correctness");
    expect(await Bun.file(join(a.dir, "work/p0~correctness.jsonl")).text()).toContain(`"cacheKey":"${ra.cacheKey}"`);
  });
});


describe("pool", () => {
  test("stops dispatching after the first rejection, waits for in-flight items, then rejects", async () => {
    const started: number[] = [];
    const settled: number[] = [];
    const bothIn = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    const fail = Promise.withResolvers<void>();
    const zeroFailed = Promise.withResolvers<void>();
    let entered = 0;
    const done = pool([0, 1, 2, 3, 4], 2, async n => {
      started.push(n);
      entered++;
      if (entered === 2) bothIn.resolve();
      if (n === 0) {
        try {
          await fail.promise;
        } catch (e) {
          zeroFailed.resolve();
          throw e;
        }
      }
      await hold.promise;
      settled.push(n);
      return n;
    });
    await bothIn.promise;
    fail.reject(new Error("boom"));
    await zeroFailed.promise;
    hold.resolve();
    await expect(done).rejects.toBeDefined();
    expect(started).toEqual([0, 1]);
    expect(settled).toEqual([1]);
  });
});

describe("acquireRunLock", () => {
  test("treats EPERM as alive; a dead lock is taken over by exactly one waiter", async () => {
    const dest = await mkdtemp(join(tmpdir(), "finder-lock-"));
    tmpDirs.push(dest);
    await writeFile(join(dest, ".lock"), "1\n");
    await expect(acquireRunLock(dest)).rejects.toBeDefined();
    await writeFile(join(dest, ".lock"), "2147483646\n");
    const results = await Promise.allSettled([acquireRunLock(dest), acquireRunLock(dest)]);
    const wins = results.filter(r => r.status === "fulfilled");
    expect(wins).toHaveLength(1);
    expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
    await (wins[0] as PromiseFulfilledResult<() => Promise<void>>).value();
  });
});
