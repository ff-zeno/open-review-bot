import { ProcessLimiter, sharedProviderLimiter } from "../lib/omp-limit.ts";

export type ScheduledPass<T> = {
  model: string;
  tokens: number;
  /** Cache group key (`cacheGroupKey`). Passes of one group share a primed prefix; absent = a group of its own. */
  group?: string;
  /** `ready()` tells the scheduler the provider can serve this pass's prefix from cache (`LlmRequest.onPrefixReady`). */
  run: (ctx: { ready: () => void }) => Promise<T>;
};

export type ScheduledResult<T> = {
  results: Array<T | undefined>;
  skipped: boolean[];
  firstError: unknown;
  partial: boolean;
  costUsd: number;
  /** Item indexes that ran as their group's primer. */
  primers: Set<number>;
};

/** When a group's siblings may start, measured from the primer (plan Phase 1). */
export type Readiness =
  | { kind: "prefix_ready"; fallbackMs: number }
  | { kind: "after_start"; ms: number };

/**
 * Siblings start when the primer's prompt is fully read (`ready()`: Anthropic `message_start`, Refuseless first token),
 * or at the fallback if that never comes. A fixed delay after the primer starts let GLM siblings arrive mid-prefill and
 * read little or nothing; waiting for the primer to end costs its whole output time.
 */
export function defaultReadiness(model: string): Readiness {
  const provider = modelProvider(model);
  if (provider === "anthropic") return { kind: "prefix_ready", fallbackMs: 20_000 };
  if (provider === "refuseless") return { kind: "prefix_ready", fallbackMs: 60_000 };
  return { kind: "after_start", ms: 0 };
}

/** Provider family from the model id prefix (`deepinfra-flux/…` → `deepinfra`). */
export function modelProvider(model: string): string {
  const prefix = (model.split("/")[0] ?? model).toLowerCase();
  return prefix.replace(/-flux$/, "").replace(/-credits$/, "").replace(/-api$/, "");
}

/**
 * Concurrency limit of one model: a `provider_concurrency` key naming the model id wins, then its provider family.
 * Anthropic with neither is unlimited (null); other providers fall back to `default`, then 8. Anthropic's org limit
 * counts every model, so its cap is one family key (`anthropic`) shared by Haiku and Opus.
 */
export function concurrencyLimit(model: string, caps: Record<string, number>): { key: string; limit: number } | null {
  if (caps[model] != null) return { key: model, limit: caps[model]! };
  const provider = modelProvider(model);
  if (caps[provider] != null) return { key: provider, limit: caps[provider]! };
  if (provider === "anthropic") return null;
  return { key: provider, limit: caps.default ?? 8 };
}

/** Longest-expected first: DeepSeek, then larger packets. */
export function scheduleScore(model: string, tokens: number): number {
  const slow = model.toLowerCase().includes("deepseek") ? 1_000_000 : 0;
  return slow + Math.max(0, tokens);
}

export function timeoutForModel(model: string, fallback: number, overrides?: Record<string, number>): number {
  const map = overrides ?? {};
  const lower = model.toLowerCase();
  let best: { key: string; val: number } | undefined;
  for (const [key, val] of Object.entries(map)) {
    if (!Number.isFinite(val)) continue;
    if (lower.includes(key.toLowerCase()) && (!best || key.length > best.key.length)) best = { key, val };
  }
  return best?.val ?? fallback;
}

/** Permit priority bands (lower first): released siblings before new primers, so warm groups finish first. */
const FIRST = 0;
const LATER = 1_000_000;

/**
 * One job-wide queue of cache groups. The first pass of each group (by score: DeepSeek, then larger packets) is its
 * primer; the rest are siblings that wait until the primer is ready (`readiness`), and a primer that fails or is
 * skipped releases them anyway. A sibling queues only once its primer is ready, so a primer always starts first; under
 * a provider cap released siblings outrank new primers, so a group's lanes run while its cache (5 min) is warm.
 * Items stay in input order for records. Failures wait for every started (and queued) pass, then the first error in
 * input order is returned, not thrown, so billed logs are on disk.
 */
export async function runScheduledPasses<T>(opts: {
  items: ScheduledPass<T>[];
  providerConcurrency: Record<string, number>;
  signal?: AbortSignal;
  deadlineMs?: number;
  costCeilingUsd?: number;
  costOf?: (result: T) => number;
  providerLimiters?: Map<string, ProcessLimiter>;
  remainingPasses?: { n: number };
  readiness?: (model: string) => Readiness;
}): Promise<ScheduledResult<T>> {
  const n = opts.items.length;
  const results = new Array<T | undefined>(n);
  const skipped = new Array<boolean>(n).fill(false);
  const errors = new Array<unknown>(n);
  const remaining = opts.remainingPasses ?? { n };
  const readinessOf = opts.readiness ?? defaultReadiness;
  let partial = false;
  let spent = 0;

  const order = opts.items.map((_, i) => i).sort((a, b) => {
    const sa = scheduleScore(opts.items[a]!.model, opts.items[a]!.tokens);
    const sb = scheduleScore(opts.items[b]!.model, opts.items[b]!.tokens);
    return sb - sa || a - b;
  });

  // The first pass of each group in start order is its primer; `release` opens the group's siblings.
  const groups = new Map<string, { primer: number; ready: Promise<void>; release: () => void }>();
  for (const idx of order) {
    const key = opts.items[idx]!.group;
    if (key == null || groups.has(key)) continue;
    const { promise, resolve } = Promise.withResolvers<void>();
    groups.set(key, { primer: idx, ready: promise, release: resolve });
  }
  const primers = new Set<number>();
  for (const idx of order) {
    const key = opts.items[idx]!.group;
    if (key == null || groups.get(key)!.primer === idx) primers.add(idx);
  }

  const limiters = opts.providerLimiters ?? new Map<string, ProcessLimiter>();
  const limiterOf = (model: string): ProcessLimiter | null => {
    const cap = concurrencyLimit(model, opts.providerConcurrency);
    if (!cap) return null;
    const existing = limiters.get(cap.key);
    if (existing) return existing;
    const created = opts.providerLimiters ? new ProcessLimiter(cap.limit) : sharedProviderLimiter(cap.key, cap.limit);
    limiters.set(cap.key, created);
    return created;
  };

  const budgetHit = () =>
    (opts.deadlineMs != null && Date.now() >= opts.deadlineMs) ||
    (opts.costCeilingUsd != null && spent >= opts.costCeilingUsd);

  await Promise.all(order.map(async idx => {
    const item = opts.items[idx]!;
    const group = item.group == null ? undefined : groups.get(item.group);
    const primer = primers.has(idx);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!primer) await group!.ready;
      const band = primer ? LATER : FIRST;
      const limiter = limiterOf(item.model);
      const release = limiter ? await limiter.acquire(opts.signal, band + remaining.n) : () => {};
      if (!release) {
        skipped[idx] = true;
        partial = true;
        return;
      }
      try {
        if (opts.signal?.aborted || budgetHit()) {
          skipped[idx] = true;
          partial = true;
          return;
        }
        remaining.n = Math.max(0, remaining.n - 1);
        let ready = () => {};
        if (primer && group) {
          const rule = readinessOf(item.model);
          ready = rule.kind === "prefix_ready" ? group.release : () => {};
          timer = setTimeout(group.release, rule.kind === "prefix_ready" ? rule.fallbackMs : rule.ms);
        }
        try {
          const result = await item.run({ ready });
          results[idx] = result;
          spent += opts.costOf?.(result) ?? 0;
        } catch (e) {
          errors[idx] = e;
        }
      } finally {
        release();
      }
    } finally {
      // A primer that ends, fails or is skipped releases its siblings: a missed cache must not block a review.
      clearTimeout(timer);
      if (primer) group?.release();
    }
  }));

  return { results, skipped, firstError: errors.find(e => e !== undefined), partial, costUsd: spent, primers };
}
