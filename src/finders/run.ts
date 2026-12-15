import { link, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadGlobalConfig } from "../lib/config.ts";
import { isBillingReplayInvalid, terminalProviderError } from "../lib/anthropic-billing.ts";
import { isCreditExhaustionError } from "../lib/anthropic-credit-error.ts";
import { callModel, type LlmCall, type LlmRequest, type LlmResult } from "../llm/client.ts";
import { LLM_MODELS } from "../llm/models.ts";
import { cacheGroupKey, FINDER_PREAMBLE } from "../llm/request.ts";
import { invocationTag } from "../metrics/run-cost.ts";
import { parseFinderText } from "./parse.ts";
import { renderPacket } from "./render.ts";
import { modelProvider } from "./schedule.ts";
import type { FinderPass, Packet } from "./types.ts";
import type { PassRecord } from "./write-run.ts";

export type Usage = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  cost?: { total?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
};

export type FinderModel = {
  slug: string;
  label: string;
  model: string;
  thinking: string | null;
  shuffle: boolean;
  /** USD per 1M tokens; used by `costUsd` when usage.cost is absent. */
  price: { input: number; output: number; cacheRead: number };
};

/** Text, usage and terminal error of a finder log (the OMP-compatible JSONL that every try log uses). */
export function extractJsonl(stdout: string): {
  text: string;
  usage: Usage | null;
  provider_model?: string;
  errorMessage?: string;
  stopReason?: string;
} {
  let text = "";
  let usage: Usage | null = null;
  let provider_model: string | undefined;
  let stopReason: string | undefined;
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let ev: unknown;
    try {
      ev = JSON.parse(t) as unknown;
    } catch {
      continue;
    }
    if (ev == null || typeof ev !== "object") continue;
    const rec = ev as {
      type?: unknown;
      assistantMessageEvent?: { type?: unknown; content?: unknown };
      message?: {
        role?: unknown;
        usage?: unknown;
        provider?: unknown;
        model?: unknown;
        errorMessage?: unknown;
        stopReason?: unknown;
      };
    };
    if (rec.type === "message_update" && rec.assistantMessageEvent?.type === "text_end") {
      if (typeof rec.assistantMessageEvent.content === "string") text = rec.assistantMessageEvent.content;
    }
    if (rec.type === "message_end" && rec.message?.role === "assistant") {
      if (rec.message.usage != null && typeof rec.message.usage === "object") usage = addUsage(usage, rec.message.usage as Usage);
      const p = rec.message.provider;
      const m = rec.message.model;
      if (typeof p === "string" && typeof m === "string") provider_model = `${p}/${m}`;
      if (typeof rec.message.stopReason === "string") stopReason = rec.message.stopReason;
    }
  }
  const errorMessage = terminalProviderError(stdout);
  return { text, usage, provider_model, errorMessage, stopReason };
}

export function costUsd(model: FinderModel, usage: Usage | null): number {
  if (usage?.cost?.total != null && Number.isFinite(usage.cost.total)) return usage.cost.total;
  if (usage == null) return 0;
  const inTok = usage.input ?? 0;
  const outTok = usage.output ?? 0;
  const cache = usage.cacheRead ?? 0;
  return (inTok * model.price.input + outTok * model.price.output + cache * model.price.cacheRead) / 1_000_000;
}

export function passWorkStem(pass: FinderPass): string {
  return `${pass.packet_id}~${pass.lane}`;
}

/** Reuse complete findings of an earlier call; terminal credit errors must be attempted afresh. */
export async function replayPassFromRaw(opts: {
  spec: FinderModel;
  pass: FinderPass;
  workDir: string;
}): Promise<(PassRecord & { usage: Usage | null; stdout: string }) | null> {
  const jsonlPath = join(opts.workDir, `${passWorkStem(opts.pass)}.jsonl`);
  const f = Bun.file(jsonlPath);
  if (!(await f.exists())) return null;
  const stdout = await f.text();
  if (stdout.trim().length === 0) return null;
  if (isBillingReplayInvalid(stdout)) return null;
  const extracted = extractJsonl(stdout);
  if (opts.spec.model.startsWith("anthropic/") && extracted.provider_model === opts.spec.model.replace(/^anthropic\//, "claude-code/")) {
    if (extracted.errorMessage || !extracted.text.trim()) return null;
    // Subscription value belongs in the try log, never in the API budget or API cache statistics.
    extracted.usage = null;
  } else if (extracted.provider_model != null && extracted.provider_model !== opts.spec.model) return null;
  // Reused passes keep their original wall: the log's session start (ISO) to the last assistant message's completedAt.
  const started = Date.parse(stdout.match(/"type":"session"[^\n]*?"timestamp":"([^"]+)"/)?.[1] ?? "");
  const ended = Math.max(0, ...[...stdout.matchAll(/"completedAt":(\d{13})/g)].map(m => Number(m[1])));
  const ms = Number.isFinite(started) && Number.isFinite(ended) && ended >= started ? ended - started : 0;
  if (extracted.text.trim().length === 0) {
    if (!extracted.errorMessage) return null;
    return {
      pass: opts.pass,
      result: { lane: opts.pass.lane, model: opts.spec.model, approve: false, findings: [] },
      model: opts.spec.model,
      thinking: opts.spec.thinking,
      ms,
      error: `finder error: ${extracted.errorMessage.slice(0, 400)}`,
      dropped: 0,
      clipped: 0,
      usage: extracted.usage,
      stdout,
    };
  }
  const parsed = parseFinderText(extracted.text, opts.pass.lane, opts.spec.model);
  if ("error" in parsed) return null;
  return {
    pass: opts.pass,
    result: parsed.result,
    model: opts.spec.model,
    thinking: opts.spec.thinking,
    ms,
    dropped: parsed.dropped,
    clipped: parsed.clipped,
    usage: extracted.usage,
    stdout,
  };
}

/** Default hard wall clock per finder pass attempt (`stages.finders.timeout_s`). */
export const FINDER_TIMEOUT_S = 600;
/** Default silence limit per finder pass attempt (`stages.finders.idle_timeout_s`). */
export const FINDER_IDLE_TIMEOUT_S = 90;
/** Longest wait honoured from a 429 `retry-after`, and the cap of the exponential 429 backoff. */
const MAX_RATE_LIMIT_WAIT_MS = 120_000;
/** First 429 backoff without `retry-after`; doubles per 429 (10 s, 20 s, 40 s, 80 s, then 120 s). */
const RATE_LIMIT_BASE_MS = 10_000;
/** Calls a pass may make that end in 429 before it fails; 429s do not use the one ordinary retry. */
export const MAX_RATE_LIMITED_CALLS = 5;

/** Wait before the next call after the `n`th 429 (1-based): `retry-after` when sent, else backoff with ±20% jitter. */
export function rateLimitWaitMs(n: number, retryAfterMs?: number, random: () => number = Math.random): number {
  if (retryAfterMs != null) return Math.min(Math.max(0, retryAfterMs), MAX_RATE_LIMIT_WAIT_MS);
  const base = Math.min(RATE_LIMIT_BASE_MS * 2 ** (n - 1), MAX_RATE_LIMIT_WAIT_MS);
  return Math.round(base * (0.8 + 0.4 * random()));
}

/**
 * Lane instruction, sent after the shared packet. Every lane gets the whole packet so its text, and the cached prefix,
 * is the same for every lane; a lane routed to only some clusters is told which ones here.
 */
export function finderInstruction(pass: FinderPass, packet: Packet): string {
  const subset = pass.cluster_ids.length < packet.clusters.length
    ? ` Review only clusters ${pass.cluster_ids.join(", ")}; the other clusters are context, report nothing in them.`
    : "";
  return `Review packet ${pass.packet_id} for the ${pass.lane} lane.${subset} Return only the JSON object for lane "${pass.lane}": {lane, model, approve, findings[]}. At most 12 findings.`;
}

/**
 * Per-try log in the OMP JSONL shape that `extractJsonl`, `replayPassFromRaw` and `collectRunCost` read: a session
 * line, the answer text, and one assistant `message_end` with usage. The cache group key rides on the session and
 * `message_end` lines (the `run_usage` row has no column for it).
 */
export function finderTryLog(res: LlmResult, cacheKey: string): string {
  const lines: unknown[] = [{ type: "session", timestamp: new Date(res.startedAt).toISOString(), cacheKey }];
  if (res.text) lines.push({ type: "message_update", assistantMessageEvent: { type: "text_end", content: res.text } });
  lines.push({
    type: "message_end",
    message: {
      role: "assistant",
      provider: res.provider,
      model: res.model,
      ...(res.responseId ? { responseId: res.responseId } : {}),
      timestamp: res.startedAt,
      completedAt: res.completedAt,
      stopReason: res.stopReason,
      ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
      ...(res.status ? { errorStatus: res.status } : {}),
      usage: res.usage,
      cacheKey,
    },
  });
  return `${lines.map(l => JSON.stringify(l)).join("\n")}\n`;
}

function isBillingFailure(res: LlmResult): boolean {
  return res.stopReason === "error" && (res.status === 402 || isCreditExhaustionError(res.errorMessage ?? ""));
}

const DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** One step lower than `thinking` for `modelId`, or null when already at the lowest effort (or disabled). */
export function lowerEffort(modelId: string, thinking: string | null): string | null {
  if (thinking == null || thinking === "off") return null;
  const efforts = LLM_MODELS[modelId]?.efforts ?? DEFAULT_EFFORTS;
  const idx = efforts.indexOf(thinking);
  return idx > 0 ? efforts[idx - 1]! : null;
}

function depletedClaudeCredits(req: LlmRequest, res: LlmResult): boolean {
  return (req.model === "anthropic/claude-haiku-5-5" || req.model === "anthropic/claude-opus-5-5")
    && req.model === `${res.provider}/${res.model}` && !res.timedOut && res.stopReason === "error"
    && (res.status === 400 || res.status === 402)
    && res.errorMessage != null && /\b(?:credit balance is too low|insufficient credits?|credits? (?:balance )?(?:exhausted|depleted)|not enough credits?)\b/i.test(res.errorMessage);
}

export type FinderPassResult = PassRecord & { usage: Usage | null; stdout: string; skipped?: boolean; subscriptionRetry?: boolean; cacheKey: string };

/**
 * One finder pass through the direct API client. A failed call is retried once, each ended past `timeoutSec`, or
 * sooner when the stream is silent for `idleTimeoutSec`. A 429 (provider concurrency or rate limit, model busy) does
 * not use that retry: the pass waits (`rateLimitWaitMs`) and calls again, up to `MAX_RATE_LIMITED_CALLS` 429s and
 * never past `deadlineMs`. Only a confirmed credit rejection can trigger one Claude Code attempt.
 */
export async function runPass(opts: {
  spec: FinderModel;
  packet: Packet;
  pass: FinderPass;
  promptDir: string;
  workDir: string;
  timeoutSec?: number;
  /** Silence limit per attempt; defaults to `stages.finders.idle_timeout_s`. Not applied to Claude models. */
  idleTimeoutSec?: number;
  signal?: AbortSignal;
  /** Test seam: the model call. */
  call?: LlmCall;
  onCreditExhaustion?: LlmCall;
  /** Called when the provider can serve this pass's prefix from cache. */
  onReady?: () => void;
  /** Job attempt that makes these calls; stamped into every try log so spend is attributed to the invocation. */
  jobAttempt?: number;
  /** Prepare deadline (epoch ms): a 429 wait that would end past it fails the pass instead. */
  deadlineMs?: number;
  /** Test seam: the 429 wait. */
  sleep?: (ms: number) => Promise<void>;
}): Promise<FinderPassResult> {
  const packetText = renderPacket(opts.packet);
  const cacheKey = cacheGroupKey(opts.spec.model, opts.spec.thinking, packetText);
  const existing = await replayPassFromRaw({ spec: opts.spec, pass: opts.pass, workDir: opts.workDir });
  if (existing) return { ...existing, skipped: true, cacheKey };
  const laneText = await Bun.file(resolve(opts.promptDir, `${opts.pass.lane}.md`)).text();
  await mkdir(opts.workDir, { recursive: true });
  const stem = join(opts.workDir, passWorkStem(opts.pass));
  const timeoutSec = opts.timeoutSec ?? FINDER_TIMEOUT_S;
  const idleTimeoutSec = opts.idleTimeoutSec ?? (await loadGlobalConfig()).stages?.finders.idle_timeout_s ?? FINDER_IDLE_TIMEOUT_S;
  // Claude hides its thinking, so a healthy Claude pass can stream nothing for minutes; only the total cap applies.
  const idleLimitSec = modelProvider(opts.spec.model) === "anthropic" ? undefined : idleTimeoutSec;
  const prompt = { system: FINDER_PREAMBLE, packet: packetText, suffix: `${laneText.trimEnd()}\n\n${finderInstruction(opts.pass, opts.packet)}` };
  const call = opts.call ?? callModel;
  const t0 = performance.now();
  let rec!: PassRecord & { usage: Usage | null; stdout: string };
  let usage: Usage | null = null;
  const sleep = opts.sleep ?? Bun.sleep;
  let failures = 0;
  let limited = 0;
  let subscription: LlmCall | undefined;
  let thinking = opts.spec.thinking;
  let activeCacheKey = cacheKey;
  let downgraded = false;
  for (let attempt = 1; ; attempt++) {
    const request: LlmRequest = {
      model: opts.spec.model,
      thinking,
      prompt,
      cacheKey: activeCacheKey,
      signal: opts.signal,
      timeoutMs: timeoutSec * 1000,
      ...(idleLimitSec != null ? { idleTimeoutMs: idleLimitSec * 1000 } : {}),
      ...(opts.onReady ? { onPrefixReady: opts.onReady } : {}),
    };
    const res = await (subscription ?? call)(request);
    const stdout = finderTryLog(res, activeCacheKey);
    // Every try keeps its own log, so a retried pass leaves evidence of each billed call. The name carries the job
    // attempt and the try, so a later job attempt never reuses an earlier call's log name. A timed-out try never
    // becomes canonical, so a resumed run reruns the pass. The canonical `<stem>.jsonl` is a copy of the latest
    // complete try (success or provider error) and is what replayPassFromRaw reuses; it is never billed evidence.
    // A 429 or billing failure is not canonical either: a resumed run calls again instead of replaying the refusal.
    const tried = `${stem}.${invocationTag(opts.jobAttempt ?? 1)}.a${attempt}`;
    await Bun.write(`${res.timedOut ? `${tried}.timeout` : tried}.jsonl`, stdout);
    rec = passFromResult({ spec: { ...opts.spec, thinking }, pass: opts.pass }, res, stdout, timeoutSec, idleTimeoutSec, attempt);
    if (res.provider !== "claude-code") usage = addUsage(usage, rec.usage);
    if (!subscription && opts.onCreditExhaustion && depletedClaudeCredits(request, res)
      && !opts.signal?.aborted && (opts.deadlineMs == null || Date.now() < opts.deadlineMs)) {
      subscription = opts.onCreditExhaustion;
      // No API prefix was cached. Release the waiting lanes instead of waiting on the CLI.
      opts.onReady?.();
      continue;
    }
    const nextThinking = !subscription && rec.error && res.stopReason === "length" && !downgraded ? lowerEffort(opts.spec.model, thinking) : null;
    if (!res.timedOut && res.stopReason !== "aborted" && res.status !== 429 && !isBillingFailure(res) && nextThinking == null) {
      await Bun.write(`${stem}.jsonl`, stdout);
    }
    if (nextThinking != null) {
      thinking = nextThinking;
      activeCacheKey = cacheGroupKey(opts.spec.model, thinking, packetText);
      downgraded = true;
      continue;
    }
    if (subscription || !rec.error || res.stopReason === "length" || isBillingFailure(res) || opts.signal?.aborted) break;
    if (res.status === 429) {
      limited++;
      const wait = rateLimitWaitMs(limited, res.retryAfterMs);
      const pastDeadline = opts.deadlineMs != null && Date.now() + wait >= opts.deadlineMs;
      if (limited >= MAX_RATE_LIMITED_CALLS || pastDeadline) {
        const why = pastDeadline ? "the next wait would pass the prepare deadline" : `limit of ${MAX_RATE_LIMITED_CALLS}`;
        rec = { ...rec, error: `finder error: 429 rate limited ${limited} times on ${opts.spec.model} (${why}): ${rec.error!.replace(/^finder error: /, "")}` };
        break;
      }
      await sleep(wait);
      continue;
    }
    if (++failures >= 2) break;
  }
  return { ...rec, usage, subscriptionRetry: !!subscription, ms: Math.round(performance.now() - t0), cacheKey: activeCacheKey };
}

/** Billed tokens and cost of every attempt, so a retried pass is not under-counted. */
function addUsage(a: Usage | null, b: Usage | null): Usage | null {
  if (!a || !b) return a ?? b;
  const n = (x?: number, y?: number) => (x == null && y == null ? undefined : (x ?? 0) + (y ?? 0));
  const cost = a.cost || b.cost ? { total: n(a.cost?.total, b.cost?.total), input: n(a.cost?.input, b.cost?.input), output: n(a.cost?.output, b.cost?.output), cacheRead: n(a.cost?.cacheRead, b.cost?.cacheRead), cacheWrite: n(a.cost?.cacheWrite, b.cost?.cacheWrite) } : undefined;
  return {
    input: n(a.input, b.input),
    output: n(a.output, b.output),
    cacheRead: n(a.cacheRead, b.cacheRead),
    cacheWrite: n(a.cacheWrite, b.cacheWrite),
    totalTokens: n(a.totalTokens, b.totalTokens),
    ...(cost ? { cost } : {}),
  };
}

function passFromResult(
  opts: { spec: FinderModel; pass: FinderPass },
  res: LlmResult,
  stdout: string,
  timeoutSec: number,
  idleTimeoutSec: number,
  attempt: number,
): PassRecord & { usage: Usage | null; stdout: string } {
  const base = { pass: opts.pass, model: opts.spec.model, thinking: opts.spec.thinking, ms: 0, usage: res.usage, stdout };
  const fail = (error: string) => ({ ...base, result: { lane: opts.pass.lane, model: opts.spec.model, approve: false, findings: [] }, error, dropped: 0, clipped: 0 });
  if (res.timedOut) {
    return fail(res.stalled
      ? `finder error: no model output for ${idleTimeoutSec}s on ${opts.spec.model} (attempt ${attempt})`
      : `finder error: timeout after ${timeoutSec}s on ${opts.spec.model} (attempt ${attempt})`);
  }
  if (res.stopReason === "aborted") return fail(`finder error: aborted on ${opts.spec.model} (attempt ${attempt})`);
  if (res.stopReason === "error") {
    const message = (res.errorMessage ?? "provider error").slice(0, 400);
    if (isBillingFailure(res)) {
      const provider = res.provider || modelProvider(opts.spec.model) || "provider";
      return fail(`finder error: ${provider} credits/balance exhausted (HTTP ${res.status ?? 402}): ${message}`);
    }
    return fail(`finder error: ${message}`);
  }
  const parsed = res.text.trim().length > 0 ? parseFinderText(res.text, opts.pass.lane, opts.spec.model) : null;
  if (res.stopReason === "length" && (parsed == null || "error" in parsed)) {
    return fail(`output cap reached (${res.usage.output} tokens) without an answer`);
  }
  if (parsed == null) return fail("finder error: empty model text");
  if ("error" in parsed) return fail(parsed.error);
  return { ...base, result: parsed.result, dropped: parsed.dropped, clipped: parsed.clipped };
}

/**
 * Exclusive lock on a run dir (`<dest>/.lock` holding the owner PID): two runners on one work dir would run the
 * same passes twice. A dead holder's lock is stale and taken over. Returns the release function.
 */
export async function acquireRunLock(dest: string): Promise<() => Promise<void>> {
  await mkdir(dest, { recursive: true });
  const lockPath = join(dest, ".lock");
  const tmpPath = `${lockPath}.${process.pid}`;
  await writeFile(tmpPath, `${process.pid}\n`);
  try {
    for (;;) {
      try {
        // link() publishes the complete PID file atomically and fails if a lock already exists.
        await link(tmpPath, lockPath);
        return () => unlink(lockPath).catch(() => {});
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      const raw = (await readFile(lockPath, "utf8").catch(() => "")).trim();
      const holder = Number(raw);
      let alive = false;
      if (Number.isInteger(holder) && holder > 0) {
        try {
          process.kill(holder, 0);
          alive = true;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "EPERM") alive = true;
        }
      }
      if (alive) throw new Error(`${dest} is locked by live PID ${holder}; refusing to start a second runner`);
      const stalePath = `${lockPath}.stale.${process.pid}.${Math.random().toString(36).slice(2)}`;
      try {
        await rename(lockPath, stalePath);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw e;
      }
      const confirmed = (await readFile(stalePath, "utf8").catch(() => "")).trim();
      if (confirmed !== raw) {
        await rename(stalePath, lockPath).catch(() => {});
        continue;
      }
      await unlink(stalePath).catch(() => {});
    }
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

/** Run `fn` over `items` with at most `n` in flight; results come back in input order, not completion order. */
export async function pool<T, R>(items: T[], n: number, fn: (t: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed: unknown;
  let rejected = false;
  const workers = Array.from({ length: Math.min(Math.max(1, n), items.length) }, async () => {
    while (!rejected && next < items.length) {
      const cur = next++;
      try {
        results[cur] = await fn(items[cur]!, cur);
      } catch (e) {
        rejected = true;
        failed ??= e;
      }
    }
  });
  await Promise.all(workers);
  if (rejected) throw failed;
  return results;
}
