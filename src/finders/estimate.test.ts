import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendEstimateToAck,
  applyPartialBanner,
  estimateFinderWork,
  formatEstimateLine,
  PARTIAL_REVIEW_BANNER,
  passSeconds,
} from "./estimate.ts";

const GLM = "openrouter-flux/z-ai/glm-5.3-flash";
const OPUS = "anthropic-credits/claude-opus-5-5";
const HAIKU = "anthropic-credits/claude-haiku-4-5";
const DEEPSEEK = "deepinfra-flux/deepseek-ai/DeepSeek-V4.1-Flash-1017";

describe("passSeconds", () => {
  test("uses PR 1971 measured durations", () => {
    expect(passSeconds(GLM, 25_000)).toBe(12);
    expect(passSeconds(OPUS, 25_000)).toBe(19);
    expect(passSeconds(HAIKU, 25_000)).toBe(139);
    expect(passSeconds(DEEPSEEK, 0)).toBe(33);
    expect(passSeconds(DEEPSEEK, 10_000)).toBeCloseTo(59, 5);
    expect(passSeconds(DEEPSEEK, 55_000)).toBeCloseTo(176, 0);
  });
});

describe("estimateFinderWork", () => {
  test("writes pass counts and a positive minute/cost estimate", () => {
    const estimate = estimateFinderWork({
      ensemble: "large",
      packets: 9,
      providerConcurrency: { deepinfra: 8, openrouter: 6, anthropic: 4 },
      jobs: [
        { model: DEEPSEEK, tokens: 25_000 },
        { model: GLM, tokens: 25_000 },
        { model: OPUS, tokens: 25_000 },
      ],
    });
    expect(estimate).toMatchObject({ ensemble: "large", packets: 9, passes: 3 });
    expect(estimate.estimated_minutes).toBeGreaterThan(0);
    expect(estimate.estimated_cost_usd).toBeGreaterThan(0);
    expect(formatEstimateLine(estimate)).toContain("3 finder passes");
  });

  test("wall minutes serialise each limited model on its own cap; Anthropic runs unlimited", () => {
    const jobs = Array.from({ length: 6 }, () => ({ model: DEEPSEEK, tokens: 40_000 }));
    const workSec = 6 * passSeconds(DEEPSEEK, 40_000);
    const narrow = estimateFinderWork({ ensemble: "large", packets: 6, jobs, providerConcurrency: { [DEEPSEEK]: 1 } });
    const wide = estimateFinderWork({ ensemble: "large", packets: 6, jobs, providerConcurrency: { [DEEPSEEK]: 6 } });
    expect(narrow.estimated_minutes).toBe(Math.max(1, Math.round(workSec / 60)));
    expect(wide.estimated_minutes).toBe(Math.max(1, Math.round(workSec / 6 / 60)));
    const opus = Array.from({ length: 6 }, () => ({ model: OPUS, tokens: 40_000 }));
    const parallel = estimateFinderWork({ ensemble: "large", packets: 6, jobs: [...opus, ...opus], providerConcurrency: {} });
    expect(parallel.estimated_minutes).toBe(Math.max(1, Math.round(passSeconds(OPUS, 40_000) / 60)));
  });
});

describe("appendEstimateToAck", () => {
  test("appends the estimate once onto an existing acknowledgement", () => {
    const line = "Estimate: 3 finder passes, about 2 min, about $1.20 (large ensemble, 9 packets).";
    const once = appendEstimateToAck("A full review of `abc1234` is queued. It has not started yet.", line);
    expect(once).toContain(line);
    expect(appendEstimateToAck(once, line)).toBe(once);
  });
});

describe("applyPartialBanner", () => {
  test("prepends the banner once when partial.json exists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "estimate-"));
    await Bun.write(join(dir, "partial.json"), `${JSON.stringify({ reason: "prepare_timeout" })}\n`);
    await Bun.write(join(dir, "review.json"), `${JSON.stringify({ walkthrough: ["ok"] }, null, 2)}\n`);
    expect(await applyPartialBanner(dir)).toBe(true);
    expect(await applyPartialBanner(dir)).toBe(true);
    const review = JSON.parse(await Bun.file(join(dir, "review.json")).text()) as { walkthrough: string[] };
    expect(review.walkthrough).toEqual([PARTIAL_REVIEW_BANNER, "ok"]);
  });
});
