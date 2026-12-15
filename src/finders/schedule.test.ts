import { describe, expect, test } from "bun:test";
import { ProcessLimiter } from "../lib/omp-limit.ts";
import { concurrencyLimit, modelProvider, runScheduledPasses, scheduleScore, timeoutForModel } from "./schedule.ts";
import { DEFAULT_PROVIDER_CONCURRENCY } from "./types.ts";

describe("timeoutForModel", () => {
  test("an override applies to matching models; others use the stage timeout", () => {
    expect(timeoutForModel("opencode-go/deepseek-v4.1-flash", 900)).toBe(900);
    expect(timeoutForModel("openrouter-flux/z-ai/glm-5.3-flash", 600, { deepseek: 360 })).toBe(600);
    expect(timeoutForModel("deepseek-chat", 600, { deepseek: 360 })).toBe(360);
  });
});

describe("modelProvider", () => {
  test("strips flux/credits suffixes from the model prefix", () => {
    expect(modelProvider("deepinfra-flux/deepseek-ai/DeepSeek-V4.1-Flash-1017")).toBe("deepinfra");
    expect(modelProvider("anthropic-credits/claude-opus-5-5")).toBe("anthropic");
    expect(modelProvider("openrouter-flux/z-ai/glm-5.3-flash")).toBe("openrouter");
    expect(modelProvider("opencode-go/deepseek-v4.1-flash")).toBe("opencode-go");
    expect(modelProvider("opencode-go/glm-5.3-flash")).toBe("opencode-go");
  });
});

describe("runScheduledPasses", () => {
  test("releases a provider permit so a later model can reuse it", async () => {
    const limiter = new ProcessLimiter(1);
    const limiters = new Map([["deepinfra", limiter], ["openrouter", limiter]]);
    const order: string[] = [];
    const scheduled = await runScheduledPasses({
      items: [
        { model: "deepinfra-flux/a", tokens: 1, run: async () => { order.push("a"); return "a"; } },
        { model: "openrouter-flux/b", tokens: 1, run: async () => { order.push("b"); return "b"; } },
      ],
      providerConcurrency: { default: 1 },
      providerLimiters: limiters,
    });
    expect(scheduled.results).toEqual(["a", "b"]);
    expect(order).toEqual(["a", "b"]);
    expect(scheduled.firstError).toBeUndefined();
  });

  test("frontier starts before a slow DeepSeek pass finishes", async () => {
    const started: string[] = [];
    const deepseekHold = Promise.withResolvers<void>();
    const frontierStarted = Promise.withResolvers<void>();
    const scheduled = runScheduledPasses({
      items: [
        { model: "openrouter-flux/glm", tokens: 10, run: async () => { started.push("glm"); return "glm"; } },
        {
          model: "deepinfra-flux/deepseek",
          tokens: 10,
          run: async () => {
            started.push("deepseek");
            await deepseekHold.promise;
            return "deepseek";
          },
        },
        {
          model: "anthropic-credits/opus",
          tokens: 10,
          run: async () => {
            started.push("frontier");
            frontierStarted.resolve();
            return "frontier";
          },
        },
      ],
      providerConcurrency: { deepinfra: 1, openrouter: 1, anthropic: 1 },
      providerLimiters: new Map(),
    });
    await frontierStarted.promise;
    expect(started).toContain("deepseek");
    expect(started).toContain("frontier");
    expect(started.indexOf("deepseek")).toBeLessThan(started.indexOf("frontier"));
    deepseekHold.resolve();
    const result = await scheduled;
    expect(result.results).toEqual(["glm", "deepseek", "frontier"]);
  });

  test("a small job gets permits ahead of a big job", async () => {
    const limiter = new ProcessLimiter(1);
    const order: string[] = [];
    const hold = await limiter.acquire();
    const big = runScheduledPasses({
      items: [{ model: "deepinfra-flux/big", tokens: 1, run: async () => { order.push("big"); return "big"; } }],
      providerConcurrency: { deepinfra: 1 },
      providerLimiters: new Map([["deepinfra", limiter]]),
      remainingPasses: { n: 40 },
    });
    const small = runScheduledPasses({
      items: [{ model: "deepinfra-flux/small", tokens: 1, run: async () => { order.push("small"); return "small"; } }],
      providerConcurrency: { deepinfra: 1 },
      providerLimiters: new Map([["deepinfra", limiter]]),
      remainingPasses: { n: 1 },
    });
    await Promise.resolve();
    hold?.();
    await Promise.all([big, small]);
    expect(order).toEqual(["small", "big"]);
  });

  test("DeepSeek is scored ahead of a smaller GLM pass", () => {
    expect(scheduleScore("deepseek", 1)).toBeGreaterThan(scheduleScore("glm", 10_000));
  });

  test("a past deadline skips remaining work and marks partial", async () => {
    const scheduled = await runScheduledPasses({
      items: [
        { model: "glm", tokens: 1, run: async () => "done" },
        { model: "glm", tokens: 1, run: async () => "late" },
      ],
      providerConcurrency: { default: 1 },
      providerLimiters: new Map(),
      deadlineMs: Date.now() - 1,
    });
    expect(scheduled.partial).toBe(true);
    expect(scheduled.skipped.every(Boolean)).toBe(true);
    expect(scheduled.results.every(r => r == null)).toBe(true);
  });
});

describe("cache groups", () => {
  const tick = () => new Promise(r => setTimeout(r, 5));

  // case: RECIPE-003
  test("siblings never start before the primer is ready; ready() releases them", async () => {
    const events: string[] = [];
    const hold = Promise.withResolvers<void>();
    let markReady = () => {};
    const item = (name: string) => ({
      model: "anthropic/claude-haiku-5-5", tokens: 1, group: "g",
      run: async ({ ready }: { ready: () => void }) => {
        events.push(`start ${name}`);
        if (name === "primer") { markReady = ready; await hold.promise; }
        return name;
      },
    });
    const done = runScheduledPasses({ items: [item("primer"), item("s1"), item("s2")], providerConcurrency: {} });
    await tick();
    expect(events).toEqual(["start primer"]);
    markReady();
    await tick();
    expect(events.sort()).toEqual(["start primer", "start s1", "start s2"]);
    hold.resolve();
    expect((await done).primers).toEqual(new Set([0]));
  });

  test("Refuseless siblings wait for the primer's first token", async () => {
    const events: string[] = [];
    const hold = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const siblingStarted = Promise.withResolvers<void>();
    let ready = () => {};
    const done = runScheduledPasses({
      items: ["primer", "sibling"].map(name => ({
        model: "refuseless/deepseek-v4.1-flash-fast", tokens: 1, group: "g",
        run: async (ctx: { ready: () => void }) => {
          events.push(name);
          if (name === "primer") { ready = ctx.ready; started.resolve(); await hold.promise; }
          else siblingStarted.resolve();
          return name;
        },
      })),
      providerConcurrency: {}, providerLimiters: new Map(),
    });
    await started.promise;
    expect(events).toEqual(["primer"]);
    ready();
    await siblingStarted.promise;
    expect(events).toEqual(["primer", "sibling"]);
    hold.resolve();
    await done;
  });

  test("a primer that never reports ready holds its siblings until it fails, then releases them", async () => {
    const events: string[] = [];
    const result = await runScheduledPasses({
      items: ["primer", "sibling"].map(name => ({
        model: "refuseless/deepseek-v4.1-flash-fast", tokens: 1, group: "g",
        run: async () => {
          events.push(`start ${name}`);
          await tick();
          events.push(`end ${name}`);
          if (name === "primer") throw new Error("primer failed");
          return name;
        },
      })),
      providerConcurrency: {},
      providerLimiters: new Map(),
    });
    expect(events).toEqual(["start primer", "end primer", "start sibling", "end sibling"]);
    expect(result.results).toEqual([undefined, "sibling"]);
    expect((result.firstError as Error).message).toBe("primer failed");
  });

  test("every Anthropic primer starts before any Anthropic sibling", async () => {
    const started: string[] = [];
    const items = ["a", "b", "c"].flatMap(g => [0, 1, 2].map(i => ({
      model: g === "c" ? "anthropic/claude-opus-5-5" : "anthropic/claude-haiku-5-5", tokens: 1, group: g,
      run: async ({ ready }: { ready: () => void }) => { started.push(`${g}${i}`); ready(); await tick(); return `${g}${i}`; },
    })));
    const result = await runScheduledPasses({ items, providerConcurrency: {} });
    const firstSibling = started.findIndex(name => !name.endsWith("0"));
    expect(started.slice(0, firstSibling).sort()).toEqual(["a0", "b0", "c0"]);
    expect(result.results.every(r => r != null)).toBe(true);
  });

  test("a busy provider's groups do not starve another provider", async () => {
    const started: string[] = [];
    const deepHold = Promise.withResolvers<void>();
    const items = [
      ...Array.from({ length: 4 }, (_, i) => ({
        model: "refuseless-flux/deepseek-v4.1-flash-fast", tokens: 100, group: `d${i}`,
        run: async () => { started.push(`d${i}`); await deepHold.promise; return i; },
      })),
      { model: "refuseless-flux/glm-5.3-flash-abliterated", tokens: 1, group: "g", run: async () => { started.push("glm"); return 9; } },
    ];
    const done = runScheduledPasses({ items, providerConcurrency: { "refuseless-flux/deepseek-v4.1-flash-fast": 1, "refuseless-flux/glm-5.3-flash-abliterated": 1 }, providerLimiters: new Map() });
    await tick();
    expect(started).toContain("glm");
    expect(started.filter(s => s.startsWith("d"))).toHaveLength(1);
    deepHold.resolve();
    await done;
  });

  test("a per-model Refuseless limit of 6 holds; Anthropic is unlimited without a key", async () => {
    let inFlight = 0;
    let peak = 0;
    const items = Array.from({ length: 15 }, (_, i) => ({
      model: "refuseless-flux/glm-5.3-flash-abliterated", tokens: 1, group: `g${i}`,
      run: async () => { inFlight++; peak = Math.max(peak, inFlight); await tick(); inFlight--; return i; },
    }));
    await runScheduledPasses({ items, providerConcurrency: { "refuseless-flux/glm-5.3-flash-abliterated": 6 }, providerLimiters: new Map() });
    expect(peak).toBe(6);
    expect(concurrencyLimit("refuseless-flux/glm-5.3-flash-abliterated", { "refuseless-flux/glm-5.3-flash-abliterated": 6, refuseless: 8 })).toEqual({ key: "refuseless-flux/glm-5.3-flash-abliterated", limit: 6 });
    expect(concurrencyLimit("anthropic-credits/claude-opus-5-5", { default: 8 })).toBeNull();
  });

  test("30 Anthropic passes (Haiku and Opus) never exceed the shared cap of 16; Refuseless limits are unchanged", async () => {
    let inFlight = 0;
    let peak = 0;
    const items = Array.from({ length: 30 }, (_, i) => {
      const g = i % 5;
      return {
        model: g < 3 ? "anthropic-credits/claude-haiku-5-5" : "anthropic-credits/claude-opus-5-5", tokens: 1, group: `g${g}`,
        run: async ({ ready }: { ready: () => void }) => { inFlight++; peak = Math.max(peak, inFlight); ready(); await tick(); inFlight--; return i; },
      };
    });
    const result = await runScheduledPasses({ items, providerConcurrency: DEFAULT_PROVIDER_CONCURRENCY, providerLimiters: new Map() });
    expect(peak).toBe(16);
    expect(result.results.every(r => r != null)).toBe(true);
    expect(concurrencyLimit("anthropic-credits/claude-opus-5-5", DEFAULT_PROVIDER_CONCURRENCY)).toEqual({ key: "anthropic", limit: 16 });
    expect(concurrencyLimit("anthropic-credits/claude-haiku-5-5", DEFAULT_PROVIDER_CONCURRENCY)).toEqual({ key: "anthropic", limit: 16 });
    expect(concurrencyLimit("refuseless-flux/deepseek-v4.1-flash-fast", DEFAULT_PROVIDER_CONCURRENCY)).toEqual({ key: "refuseless-flux/deepseek-v4.1-flash-fast", limit: 6 });
    expect(concurrencyLimit("refuseless-flux/glm-5.3-flash-abliterated", DEFAULT_PROVIDER_CONCURRENCY)).toEqual({ key: "refuseless-flux/glm-5.3-flash-abliterated", limit: 6 });
  });

  test("under a cap, a ready primer's siblings take freed slots before another group's primer", async () => {
    const started: string[] = [];
    const items = ["a", "b"].flatMap(g => [0, 1, 2].map(i => ({
      model: "anthropic-credits/claude-haiku-5-5", tokens: g === "a" ? 2 : 1, group: g,
      run: async ({ ready }: { ready: () => void }) => { started.push(`${g}${i}`); ready(); await tick(); return `${g}${i}`; },
    })));
    await runScheduledPasses({ items, providerConcurrency: { anthropic: 1 }, providerLimiters: new Map() });
    expect(started).toEqual(["a0", "a1", "a2", "b0", "b1", "b2"]);
  });
});
