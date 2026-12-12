import { readFile, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  estimateAnthropicEquivalent,
  estimateGoEquivalent,
  isSubscriptionProvider,
  priceMeteredUsage,
  providerFamily,
  providerOf,
  type ProviderUsageDetail,
} from "./provider-costs.ts";

export { isMeteredProvider, isSubscriptionProvider, providerOf } from "./provider-costs.ts";

/**
 * Metered spend evidence of one v2 run directory, one entry per invocation. Counts only money billed per call:
 * - Runner/finder JSONL logs: Claude Code's cumulative `result` or OMP assistant `message_end` usage from metered
 *   providers (`anthropic`, `anthropic-credits`, `refuseless*`, `openrouter*`, `deepinfra*`, `openscale*`, `xai`,
 *   `openai`) at API rates. Subscription providers (`claude-code`, `openai-codex`, `google-antigravity`, `xai-oauth`,
 *   `opencode-go`) are not billed; their tokens and API-rate estimates are kept for display only.
 * - `triage.json` `cost_usd` and `route.json` `stats.cost_usd`: direct API calls priced by the stage itself.
 *
 * `cost_usd` is billed money or a documented token-rate estimate of it. `cost_known` is false when a source spent
 * money it could not price at all: a metered call with neither a reported amount nor an applicable pinned rate, a call
 * from a provider that is neither metered nor subscription, or a stage file without a finite cost. Its priced part
 * still counts; nothing is invented for the rest. Subscription calls never set `cost_known`; their API-rate equivalent
 * is display evidence only, and `provider_usage` records the reported-versus-estimated basis per call.
 *
 * `invocation` identifies the paid call, never its bytes: two calls with identical output are two charges. Every
 * writer stamps the producing job attempt (`invocationTag`) into the log name or the stage file's `job_attempt`, and
 * each log name is written once per call (it also carries the stage try, batch and fallback pick). A stamped source's
 * identity is its path or stage plus that attempt, and `attempt` is the producer. A finder's canonical `<stem>.jsonl`
 * is a copy of one try log that a later attempt replays instead of calling again, so it is never evidence. Files
 * written before stamping existed fall back to their content digest, with `attempt` null (the recording attempt).
 */
export type RunCostSource = {
  source: string;
  invocation: string;
  attempt: number | null;
  cost_usd: number;
  cost_known: boolean;
  input_tokens: number;
  output_tokens: number;
  cache_tokens: number;
  /** API-rate estimate of subscription usage in this source; never billed. Also recorded per call in `provider_usage`. */
  subscription_cost_usd?: number;
  /** Tokens from subscription providers in this source. Also recorded per call in `provider_usage`. */
  subscription_tokens?: number;
  /** Durable per-call evidence, persisted as JSON since schema v13. */
  provider_usage?: ProviderUsageDetail[];
};
/**
 * A run directory's readable spend evidence. `complete` is false when some path could not be read for a reason other
 * than being gone, so `sources` may be missing spend: count them, but never treat the attempt as fully accounted.
 */
export type RunCostCollection = { sources: RunCostSource[]; complete: boolean };

/** Name segment that stamps a billed log with the job attempt that made the call. */
export const invocationTag = (attempt: number): string => `j${attempt}`;
const STAMP = /(?:^|\.)j([1-9]\d*)\./;

export type SpendSlice = { billed: number; subscription: number; subscription_tokens: number };

/** Billed vs subscription split. Historical `run_usage` / `lane_runs` rows are classified by provider name at read time. */
export function spendOf(row: {
  source?: string;
  model?: string | null;
  cost_usd: number | null;
  input_tokens?: number;
  output_tokens?: number;
  cache_tokens?: number;
  subscription_cost_usd?: number;
  subscription_tokens?: number;
  provider_usage?: readonly ProviderUsageDetail[] | null;
}): SpendSlice {
  const cost = typeof row.cost_usd === "number" && Number.isFinite(row.cost_usd) ? row.cost_usd : 0;
  // Persisted rows keep subscription totals only in the per-call details, not in their cash column.
  if (row.provider_usage?.length) {
    const spend = { billed: cost, subscription: 0, subscription_tokens: 0 };
    for (const detail of row.provider_usage) {
      spend.subscription += detail.subscription_cost_usd;
      spend.subscription_tokens += detail.subscription_tokens;
    }
    return spend;
  }
  const liveSub = row.subscription_cost_usd ?? 0;
  const liveTok = row.subscription_tokens ?? 0;
  if (isSubscriptionProvider(providerOf(row))) {
    const tokens = (row.input_tokens ?? 0) + (row.output_tokens ?? 0) + (row.cache_tokens ?? 0);
    return { billed: 0, subscription: liveSub > 0 ? liveSub : cost, subscription_tokens: liveTok > 0 ? liveTok : tokens };
  }
  return { billed: cost, subscription: liveSub, subscription_tokens: liveTok };
}

export function sumSpend(rows: readonly Parameters<typeof spendOf>[0][]): SpendSlice {
  const out: SpendSlice = { billed: 0, subscription: 0, subscription_tokens: 0 };
  for (const row of rows) {
    const slice = spendOf(row);
    out.billed += slice.billed;
    out.subscription += slice.subscription;
    out.subscription_tokens += slice.subscription_tokens;
  }
  return out;
}

function parse(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const finite = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const reported = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const digestOf = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

const positiveInt = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : null);

type OmpUsage = {
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
  cttl?: { ephemeral5m?: unknown; ephemeral1h?: unknown };
  totalTokens?: unknown;
  contextTokens?: unknown;
  reasoningTokens?: unknown;
  estimated_cost?: unknown;
  orchestration?: { input?: unknown; output?: unknown; cacheRead?: unknown };
  cost?: { total?: unknown };
};
type OmpMessage = {
  role?: string;
  provider?: string;
  model?: string;
  responseId?: string;
  timestamp?: string | number;
  stopReason?: string;
  errorMessage?: string;
  fallbackTo?: string;
  fallbackLimit?: unknown;
  serviceTier?: string;
  usage?: OmpUsage;
};

const KNOWN_USAGE_KEYS: Record<string, true> = {
  input: true,
  output: true,
  cacheRead: true,
  cacheWrite: true,
  // Native counters and TTL breakdowns are not extra billable categories.
  cttl: true,
  totalTokens: true,
  contextTokens: true,
  reasoningTokens: true,
  estimated_cost: true,
  orchestration: true,
  cost: true,
};

/**
 * Billable categories OMP reported that this accounting does not know how to price. When such evidence exists the
 * native total is kept rather than re-derived from a subset of the categories.
 */
function hasUnpricedCategories(usage: OmpUsage): boolean {
  const billable = (value: unknown): boolean => {
    if (typeof value === "number") return Number.isFinite(value) && value > 0;
    if (Array.isArray(value)) return value.some(billable);
    return Boolean(value) && typeof value === "object" && Object.values(value as Record<string, unknown>).some(billable);
  };
  for (const [key, value] of Object.entries(usage)) {
    if (KNOWN_USAGE_KEYS[key]) continue;
    if (billable(value)) return true;
  }
  return false;
}

/** Token categories of one call. Orchestration tokens are separately billable when present; reasoning is not added. */
function tokensOf(usage: OmpUsage) {
  const orchestration = usage.orchestration ?? {};
  const oneHour = finite(usage.cttl?.ephemeral1h);
  const fiveMinute = finite(usage.cttl?.ephemeral5m);
  const declared = finite(usage.cacheWrite);
  const cacheWrite = declared > 0 ? declared : oneHour + fiveMinute;
  return {
    input: finite(usage.input) + finite(orchestration.input),
    output: finite(usage.output) + finite(orchestration.output),
    cacheRead: finite(usage.cacheRead) + finite(orchestration.cacheRead),
    cacheWrite,
    // cttl.ephemeral1h is the 1-hour portion of the writes; the rest is priced at the 5-minute rate.
    cacheWrite1h: Math.min(oneHour, cacheWrite),
  };
}

/** Native timestamps are epoch milliseconds; ISO strings are kept as reported. Missing evidence stays null. */
function occurredAt(value: unknown): string | null {
  if (typeof value === "string" && value) return value;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function* usageMessages(text: string): Generator<OmpMessage> {
  let claudeProvider: "claude-code" | "anthropic" | undefined;
  let model: string | undefined;
  for (const line of text.split("\n")) {
    if (!claudeProvider && !line.includes('"message_end"') && !line.includes('"apiKeySource"')) continue;
    const event = parse(line);
    if (event.type === "message_end") {
      const message = event.message as OmpMessage | undefined;
      if (message?.role === "assistant") yield message;
    } else if (event.type === "system" && event.subtype === "init") {
      if (event.apiKeySource === "none") claudeProvider = "claude-code";
      if (event.apiKeySource === "ANTHROPIC_API_KEY") claudeProvider = "anthropic";
      if (typeof event.model === "string") model = event.model;
    } else if (claudeProvider && event.type === "assistant") {
      const message = event.message;
      if (message && typeof message === "object" && "model" in message && typeof message.model === "string") model = message.model;
    } else if (claudeProvider && event.type === "result") {
      // Claude's terminal usage includes every turn. Counting assistant events as well would double bill them.
      const usage = event.usage && typeof event.usage === "object" ? event.usage : {};
      const models = event.modelUsage;
      const ids = models && typeof models === "object" ? Object.keys(models) : [];
      yield {
        provider: claudeProvider,
        model: ids.length === 1 ? ids[0] : model,
        stopReason: event.is_error === true ? "error" : "stop",
        usage: {
          input: "input_tokens" in usage ? usage.input_tokens : 0,
          output: "output_tokens" in usage ? usage.output_tokens : 0,
          cacheRead: "cache_read_input_tokens" in usage ? usage.cache_read_input_tokens : 0,
          cacheWrite: "cache_creation_input_tokens" in usage ? usage.cache_creation_input_tokens : 0,
          cost: { total: event.total_cost_usd },
        },
      };
      return;
    }
  }
}

function logSource(source: string, text: string): RunCostSource {
  const stamp = STAMP.exec(basename(source));
  const attempt = stamp ? Number(stamp[1]) : null;
  const invocation = attempt === null ? `${source}@${digestOf(text)}` : source;
  const out: RunCostSource = { source, invocation, attempt, cost_usd: 0, cost_known: true, input_tokens: 0, output_tokens: 0, cache_tokens: 0, subscription_cost_usd: 0, subscription_tokens: 0 };
  const details: ProviderUsageDetail[] = [];
  for (const message of usageMessages(text)) {
    const usage = message.usage ?? {};
    const provider = message.provider ?? "";
    const model = typeof message.model === "string" && message.model ? message.model : null;
    const serviceTier = typeof message.serviceTier === "string" && message.serviceTier ? message.serviceTier : null;
    const tokens = tokensOf(usage);
    const cache = tokens.cacheRead + tokens.cacheWrite;
    out.input_tokens += tokens.input;
    out.output_tokens += tokens.output;
    out.cache_tokens += cache;
    const fallback = provider === "opencode-go" && typeof message.fallbackTo === "string" ? message.fallbackTo : undefined;
    const outcome = fallback || message.stopReason === "error" || message.stopReason === "aborted" || message.errorMessage ? "failed" : "success";
    const detail: ProviderUsageDetail = {
      family: providerFamily(provider, model),
      provider,
      model,
      response_id: typeof message.responseId === "string" && message.responseId ? message.responseId : null,
      occurred_at: occurredAt(message.timestamp),
      outcome,
      ...(fallback ? { fallback_to: fallback, fallback_limit: typeof message.fallbackLimit === "string" && /^(?:5 hour|weekly|monthly)(?:, (?:5 hour|weekly|monthly))*$/.test(message.fallbackLimit) ? message.fallbackLimit : null } : {}),
      service_tier: serviceTier,
      input_tokens: tokens.input,
      cache_read_tokens: tokens.cacheRead,
      cache_write_tokens: tokens.cacheWrite,
      output_tokens: tokens.output,
      cost_usd: 0,
      cost_known: true,
      cost_basis: "unpriced",
      subscription_tokens: 0,
      subscription_cost_usd: 0,
    };
    if (isSubscriptionProvider(provider)) {
      const native = reported(usage.cost?.total) ? usage.cost.total : 0;
      const equivalent = estimateAnthropicEquivalent(model, tokens, serviceTier);
      const longHaiku = (model ?? "").toLowerCase().split("/").pop() === "claude-haiku-5-5"
        && tokens.input + tokens.cacheRead + tokens.cacheWrite > 100_000;
      // The flat profile rate understates Haiku 5.5's documented long-prompt tier; derive the equivalent there.
      const subscriptionCost = provider === "opencode-go"
        ? estimateGoEquivalent(model, tokens) ?? native
        : equivalent !== null && (native === 0 || longHaiku) ? equivalent : native;
      const subscriptionTokens = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
      out.subscription_cost_usd = (out.subscription_cost_usd ?? 0) + subscriptionCost;
      out.subscription_tokens = (out.subscription_tokens ?? 0) + subscriptionTokens;
      detail.cost_basis = "subscription";
      detail.subscription_tokens = subscriptionTokens;
      detail.subscription_cost_usd = subscriptionCost;
      details.push(detail);
      continue;
    }
    const nativeCost = reported(usage.cost?.total) ? usage.cost.total : null;
    const reportedCost = provider === "deepinfra" || provider === "deepinfra-flux" ? (reported(usage.estimated_cost) ? usage.estimated_cost : null) : null;
    const price = priceMeteredUsage({ provider, model, serviceTier, tokens, nativeCost, reportedCost, rich: hasUnpricedCategories(usage) });
    out.cost_usd += price.cost_usd;
    if (!price.cost_known) out.cost_known = false;
    detail.cost_usd = price.cost_usd;
    detail.cost_known = price.cost_known;
    detail.cost_basis = price.basis;
    details.push(detail);
  }
  if (details.length > 0) out.provider_usage = details;
  return out;
}

function stageSource(source: string, text: string): RunCostSource {
  const doc = parse(text);
  const stats = (source === "route.json" ? doc.stats : doc) as { cost_usd?: unknown; input_tokens?: unknown; output_tokens?: unknown } | undefined;
  const cost = stats?.cost_usd;
  const attempt = positiveInt(doc.job_attempt);
  const known = reported(cost);
  return {
    source,
    invocation: attempt === null ? `${source}@${digestOf(text)}` : `${source}#${invocationTag(attempt)}`,
    attempt,
    cost_usd: known ? cost : 0,
    cost_known: known,
    input_tokens: finite(stats?.input_tokens),
    output_tokens: finite(stats?.output_tokens),
    cache_tokens: 0,
    provider_usage: [{
      // Stage files come from the bounded direct decision clients (OpenAI, Mercury, Jev): never a
      // review model family. The stage prices its own token usage, so the amount is a local estimate, not a vendor report.
      family: "other",
      provider: "direct-api",
      model: null,
      response_id: null,
      occurred_at: null,
      outcome: "unknown",
      service_tier: null,
      input_tokens: finite(stats?.input_tokens),
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: finite(stats?.output_tokens),
      cost_usd: known ? cost : 0,
      cost_known: known,
      cost_basis: known ? "token_estimate" : "unpriced",
      subscription_tokens: 0,
      subscription_cost_usd: 0,
    }],
  };
}

/** Top-level checkouts in a run directory: the reviewed `tree` and `withBaseWorktree`'s `base-<uuid>`. */
const CHECKOUT = /^(?:tree|base-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * Every readable invocation in the run directory; no sources when the directory is missing or nothing ran.
 * Checked-out source is reviewed code, never spend evidence, so top-level checkouts are skipped before descent;
 * artifact dirs nested deeper keep every name. An unreadable path is skipped and the rest still counts; unless the
 * path was simply gone, that clears `complete`.
 */
export async function collectRunCost(dir: string): Promise<RunCostCollection> {
  let complete = true;
  const skip = <T>(empty: T) => (e: unknown): T => {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EISDIR") complete = false;
    return empty;
  };
  const top = await readdir(dir, { withFileTypes: true }).catch(skip([]));
  const nested = await Promise.all(top.map(async e => {
    if (!e.isDirectory()) return [e.name];
    if (CHECKOUT.test(e.name)) return [];
    const below = await readdir(join(dir, e.name), { recursive: true }).catch(skip([] as string[]));
    return [e.name, ...below.map(n => join(e.name, n))];
  }));
  const names = nested.flat().sort();
  const all = new Set(names);
  const sources: RunCostSource[] = [];
  for (const name of names) {
    const stage = name === "triage.json" || name === "route.json";
    if (!stage && !name.endsWith(".jsonl")) continue;
    if (!stage && isCanonicalCopy(name, all)) continue;
    const text = await readFile(join(dir, name), "utf8").catch(skip(null));
    if (text === null) continue;
    sources.push(stage ? stageSource(name, text) : logSource(name, text));
  }
  return { sources, complete };
}

/** A finder's canonical `<stem>.jsonl`: unstamped, with a try log `<stem>.….jsonl` beside it. */
function isCanonicalCopy(name: string, all: ReadonlySet<string>): boolean {
  if (STAMP.test(basename(name))) return false;
  const prefix = `${name.slice(0, -".jsonl".length)}.`;
  for (const other of all) if (other !== name && other.startsWith(prefix) && other.endsWith(".jsonl") && dirname(other) === dirname(name)) return true;
  return false;
}
