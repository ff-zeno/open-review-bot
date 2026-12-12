import { join } from "node:path";
import { concurrencyLimit } from "./schedule.ts";
import { DEFAULT_PROVIDER_CONCURRENCY } from "./types.ts";

export type FinderEstimate = {
  ensemble: "standard" | "large";
  packets: number;
  passes: number;
  estimated_minutes: number;
  estimated_cost_usd: number;
};

function rates(model: string): { input: number; output: number } {
  const m = model.toLowerCase();
  if (m.includes("deepseek")) return { input: 0.27, output: 1.1 };
  if (m.includes("glm")) return { input: 0.11, output: 0.34 };
  if (m.includes("haiku")) return { input: 1, output: 5 };
  if (m.includes("opus")) return { input: 5, output: 25 };
  return { input: 0.5, output: 2 };
}

/** PR 1971 measured per-pass duration. DeepSeek scales with input tokens. */
export function passSeconds(model: string, tokens: number): number {
  const m = model.toLowerCase();
  if (m.includes("deepseek")) return 33 + 2.6 * (Math.max(0, tokens) / 1000);
  if (m.includes("glm")) return 12;
  if (m.includes("haiku")) return 139;
  if (m.includes("opus")) return 19;
  return 45;
}

/** Passes, wall minutes and USD from the planned ensemble — not an invoice. */
export function estimateFinderWork(opts: {
  ensemble: "standard" | "large";
  packets: number;
  jobs: { model: string; tokens: number }[];
  providerConcurrency?: Record<string, number>;
}): FinderEstimate {
  let cost = 0;
  const caps = { ...DEFAULT_PROVIDER_CONCURRENCY, ...opts.providerConcurrency };
  const byLimiter = new Map<string, { sec: number; cap: number }>();
  opts.jobs.forEach((job, i) => {
    const r = rates(job.model);
    const sec = passSeconds(job.model, job.tokens);
    cost += (job.tokens * r.input + 2500 * r.output) / 1_000_000;
    // Unlimited (Anthropic) passes run side by side: each is its own lane.
    const limit = concurrencyLimit(job.model, caps) ?? { key: `unlimited#${i}`, limit: 1 };
    const cur = byLimiter.get(limit.key) ?? { sec: 0, cap: Math.max(1, limit.limit) };
    cur.sec += sec;
    byLimiter.set(limit.key, cur);
  });
  let wall = 0;
  for (const { sec, cap } of byLimiter.values()) wall = Math.max(wall, sec / cap);
  const minutes = Math.max(1, Math.round(wall / 60) || 1);
  return {
    ensemble: opts.ensemble,
    packets: opts.packets,
    passes: opts.jobs.length,
    estimated_minutes: minutes,
    estimated_cost_usd: Math.round(cost * 100) / 100,
  };
}


export function formatEstimateLine(estimate: FinderEstimate): string {
  return `Estimate: ${estimate.passes} finder passes, about ${estimate.estimated_minutes} min, about $${estimate.estimated_cost_usd.toFixed(2)} (${estimate.ensemble} ensemble, ${estimate.packets} packets).`;
}

export function appendEstimateToAck(body: string, line: string): string {
  if (body.includes(line) || /\bEstimate:/.test(body)) return body;
  return `${body.trimEnd()}\n\n${line}`;
}

export const PARTIAL_REVIEW_BANNER =
  "Partial review: the finder stage stopped because the prepare time or cost limit was reached. Findings from finished passes were kept; later packets were not reviewed.";

export async function applyPartialBanner(runDir: string): Promise<boolean> {
  const reviewPath = join(runDir, "review.json");
  if (!(await Bun.file(join(runDir, "partial.json")).exists()) || !(await Bun.file(reviewPath).exists())) return false;
  const review = JSON.parse(await Bun.file(reviewPath).text()) as { walkthrough?: unknown };
  const walkthrough = Array.isArray(review.walkthrough) ? review.walkthrough.filter((s): s is string => typeof s === "string") : [];
  if (walkthrough[0] === PARTIAL_REVIEW_BANNER) return true;
  review.walkthrough = [PARTIAL_REVIEW_BANNER, ...walkthrough];
  await Bun.write(reviewPath, `${JSON.stringify(review, null, 2)}\n`);
  return true;
}
