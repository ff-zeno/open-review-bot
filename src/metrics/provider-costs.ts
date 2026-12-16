/**
 * Provider-attributed money accounting for one run.
 *
 * `run_usage` rows keep the billed aggregate and, since schema v13, an optional `provider_usage` detail array. The
 * details are the durable reconciliation evidence: which model family was called, through which provider, the token
 * categories, whether the amount is provider-reported or a token-rate estimate, the served service tier, and whether
 * the observed call failed. Detail amounts are never re-priced later; each row keeps the basis observed at write time.
 *
 * Attribution follows the model provider, never the billing intermediary: a DeepSeek model billed through DeepInfra is
 * DS, a GLM model billed through OpenRouter is GLM, an Anthropic model billed through Anthropic is ANT. Anything known
 * to be outside those families is `other`; spend with no usable attribution (legacy rows, stage files without model
 * evidence) is `unknown`, never guessed into a family.
 */

export type ProviderFamily = "ds" | "glm" | "ant" | "other" | "unknown";
/**
 * How a detail's amount was obtained: `provider_estimate` is the provider's own usage figure (still not an invoice);
 * `token_estimate` is a local calculation from native catalog rates or pinned rates; `unpriced` means no credible
 * amount; `subscription` carries an API-equivalent estimate, never cash.
 */
export type ProviderCostBasis = "provider_estimate" | "token_estimate" | "unpriced" | "subscription";
export type ProviderUsageOutcome = "success" | "failed" | "unknown";

/**
 * One observed billable call. `output_tokens` already includes reasoning tokens under native accounting semantics;
 * never add a separate reasoning figure. Cache read and write are distinct provider categories and are kept apart so
 * nothing is counted twice.
 */
export type ProviderUsageDetail = {
  family: ProviderFamily;
  /** Billing provider id observed on the call (e.g. `deepinfra-flux`, `openrouter-flux`, `anthropic-credits`). */
  provider: string;
  /** Actual model id observed on the call, without its provider prefix. */
  model: string | null;
  /** Provider response id observed on the call, when present: local reconciliation without another inference call. */
  response_id?: string | null;
  /** Native message timestamp when the provider/OMP reported one; never invented for historical rows. */
  occurred_at?: string | null;
  outcome: ProviderUsageOutcome;
  fallback_to?: string;
  fallback_limit?: string | null;
  /** Served tier evidence, or null when the provider reported none. Requested tier is never evidence. */
  service_tier: string | null;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  /** Cash amount in USD. Subscription calls keep 0 here; their API-equivalent lives in `subscription_cost_usd`. */
  cost_usd: number;
  /** False when part of this observation's money could not be priced (no reported amount and no pinned rate). */
  cost_known: boolean;
  cost_basis: ProviderCostBasis;
  /** Tokens billed to a subscription instead of API credits. */
  subscription_tokens: number;
  /** API-rate equivalent of subscription usage; display evidence only, never cash spend. */
  subscription_cost_usd: number;
};

export type ProviderCostBucket = {
  cost_usd: number;
  /** False when this bucket's amount is not a complete total: missing/priceless spend or incomplete attempt coverage. */
  cost_known: boolean;
  /** True when the amount includes at least one LOCAL token-rate estimate, false for provider-reported amounts alone. */
  estimated: boolean;
  input_tokens: number;
  output_tokens: number;
  cache_tokens: number;
  subscription_tokens: number;
  subscription_cost_usd: number;
};

export type ProviderCostSummary = {
  ds: ProviderCostBucket;
  glm: ProviderCostBucket;
  ant: ProviderCostBucket;
  other: ProviderCostBucket;
  unknown: ProviderCostBucket;
  opencode_go: { calls: number; fallbacks: number; equivalent_usd: number; fallback_limits: (string | null)[] };
  cash_routes?: { family: ProviderFamily; provider: string; cost_usd: number; fallback: boolean }[];
  fallback_destinations?: Record<string, number>;
  /** True only for observed Anthropic subscription consumption; null when coverage cannot prove absence. */
  anthropic_subscription_used: boolean | null;
};

/** Structural row accepted by {@link summarizeProviderCosts}: both collected and persisted run-usage rows fit. */
export type ProviderCostRow = {
  source?: string;
  model?: string | null;
  cost_usd: number;
  cost_known: boolean;
  input_tokens?: number;
  output_tokens?: number;
  cache_tokens?: number;
  provider_usage?: readonly ProviderUsageDetail[] | null;
};

const METERED: Record<string, true> = {
  openrouter: true,
  "openrouter-flux": true,
  deepinfra: true,
  "deepinfra-flux": true,
  openscale: true,
  "openscale-flux": true,
  refuseless: true,
  "refuseless-flux": true,
  anthropic: true,
  "anthropic-credits": true,
  xai: true,
  openai: true,
};
const SUBSCRIPTION: Record<string, true> = {
  "claude-code": true,
  "openai-codex": true,
  "google-antigravity": true,
  "xai-oauth": true,
  "opencode-go": true,
};

export const isSubscriptionProvider = (provider: string): boolean => Boolean(SUBSCRIPTION[provider]);
export const isMeteredProvider = (provider: string): boolean => Boolean(METERED[provider]) || provider.startsWith("openrouter");
const isAnthropicProvider = (provider: string): boolean => provider.startsWith("anthropic") || provider === "claude-code";

/** First path segment of `provider/model`, or the provider encoded in a `finder-work/<provider%2Fmodel>/` source. */
export function providerOf(row: { source?: string; model?: string | null }): string {
  if (row.model) {
    const provider = row.model.split("/")[0] ?? "";
    if (provider) return provider;
  }
  return encodedAttribution(row.source)?.provider ?? "";
}

/** Family of one call from its provider id and actual model. Never infers a family from an aggregator alone. */
export function providerFamily(provider: string, model?: string | null): ProviderFamily {
  const p = provider.trim().toLowerCase();
  const m = (model ?? "").trim().toLowerCase();
  if (isAnthropicProvider(p)) return "ant";
  if (m.includes("deepseek")) return "ds";
  if (m.includes("glm")) return "glm";
  // Claude outside Anthropic's API is billed by someone else; do not label it ANT.
  if (m.includes("claude")) return "unknown";
  if (p.startsWith("openai") || p.startsWith("google") || p.startsWith("xai") || p.startsWith("inception") || p.startsWith("meta")) return "other";
  if (["gpt", "gemini", "grok", "mercury", "muse", "llama", "mistral"].some(name => m.includes(name))) return "other";
  return "unknown";
}

const finite = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

export type UsageTokens = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Portion of `cacheWrite` written with a 1-hour TTL, when the provider reports it. */
  cacheWrite1h?: number;
};

type Rate = { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number };
type ModelRate = { rate: Rate; longPromptMultiplier?: number };

/**
 * Pinned per-1M-token rates used only when a call reports no monetary amount. Anthropic figures are the published
 * Haiku 5.5, Sonnet 5.5 and Opus 5.5 standard rates; the 1-hour cache-write rate is 2x input and the 5-minute rate is
 * 1.25x input. Haiku 5.5 bills prompts over 100K tokens at 5x. DeepSeek/GLM figures are the pinned profile rates.
 */
const ANTHROPIC_RATES: Record<string, ModelRate> = {
  "claude-haiku-5-5": { rate: { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.20 }, longPromptMultiplier: 5 },
  "claude-sonnet-5-5": { rate: { input: 2.00, output: 10.00, cacheRead: 0.10, cacheWrite5m: 2.50, cacheWrite1h: 4.00 } },
  "claude-opus-5-5": { rate: { input: 4.00, output: 20.00, cacheRead: 0.20, cacheWrite5m: 5.00, cacheWrite1h: 8.00 } },
};
const DEEPSEEK_RATE: Rate = { input: 0.098, output: 0.294, cacheRead: 0.00294, cacheWrite5m: 0, cacheWrite1h: 0 };
// OpenScale standard tier (openscale.so/docs/models, 2026-11-17); its priority tier is not priced here.
const OPENSCALE_DEEPSEEK_RATE: Rate = { input: 0.06, output: 0.24, cacheRead: 0.003, cacheWrite5m: 0, cacheWrite1h: 0 };
// Refuseless deepseek-v4.1-flash-fast (api.refuseless.com/pricing, 2026-11-23).
const REFUSELESS_DEEPSEEK_RATE: Rate = { input: 0.01, output: 0.08, cacheRead: 0.002, cacheWrite5m: 0, cacheWrite1h: 0 };
// Refuseless deepseek-v4.1-flash-1214 (GET /v1/models, 2026-12-16).
const REFUSELESS_DEEPSEEK_1214_RATE: Rate = { input: 0.04, output: 0.12, cacheRead: 0.003, cacheWrite5m: 0, cacheWrite1h: 0 };
const REFUSELESS_GLM_RATE: Rate = { input: 0.12, output: 0.5, cacheRead: 0.025, cacheWrite5m: 0, cacheWrite1h: 0 };
const XAI_GROK_RATE: Rate = { input: 3, output: 15, cacheRead: 0.75, cacheWrite5m: 0, cacheWrite1h: 0 };
const OPENAI_SOL_RATE: Rate = { input: 2.5, output: 10, cacheRead: 0.625, cacheWrite5m: 0, cacheWrite1h: 0 };
const GLM_RATE: Rate = { input: 0.0353, output: 0.184, cacheRead: 0.0343, cacheWrite5m: 0, cacheWrite1h: 0 };
const GO_RATES: Record<string, Rate> = {
  "deepseek-v4.1-flash": { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite5m: 0, cacheWrite1h: 0 },
  "glm-5.3-flash": { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite5m: 0, cacheWrite1h: 0 },
};
// Only these profile-confirmed ids have a pinned rate. Other/future ids must not inherit it.
const DEEPSEEK_IDS: Record<string, true> = { "deepseek-v4.1-flash-1017": true };
const GLM_IDS: Record<string, true> = { "glm-5.3-flash": true };
const ANTHROPIC_LONG_PROMPT = 100_000;

const baseModel = (model: string | null): string => (model ?? "").split("/").pop()?.toLowerCase() ?? "";
const promptTokens = (tokens: UsageTokens): number => tokens.input + tokens.cacheRead + tokens.cacheWrite;
const standardTier = (tier: string | null): boolean => tier === null || /^(?:standard|default|auto)$/i.test(tier);

function rateFor(provider: string, model: string | null): ModelRate | null {
  const id = baseModel(model);
  if (isAnthropicProvider(provider)) return ANTHROPIC_RATES[id] ?? null;
  if ((provider === "deepinfra" || provider === "deepinfra-flux") && DEEPSEEK_IDS[id]) return { rate: DEEPSEEK_RATE };
  if ((provider === "openscale" || provider === "openscale-flux") && DEEPSEEK_IDS[id]) return { rate: OPENSCALE_DEEPSEEK_RATE };
  if (provider === "refuseless" || provider === "refuseless-flux") {
    if (id === "deepseek-v4.1-flash-fast") return { rate: REFUSELESS_DEEPSEEK_RATE };
    if (id === "deepseek-v4.1-flash-1214") return { rate: REFUSELESS_DEEPSEEK_1214_RATE };
    if (id === "glm-5.3-flash-abliterated") return { rate: REFUSELESS_GLM_RATE };
  }
  if (provider.startsWith("openrouter") && GLM_IDS[id]) return { rate: GLM_RATE };
  if (provider === "xai" && id === "grok-4.6") return { rate: XAI_GROK_RATE };
  if (provider === "openai" && id === "gpt-6.1-sol") return { rate: OPENAI_SOL_RATE };
  return null;
}

function fromRate(modelRate: ModelRate, tokens: UsageTokens): number {
  const multiplier = modelRate.longPromptMultiplier && promptTokens(tokens) > ANTHROPIC_LONG_PROMPT ? modelRate.longPromptMultiplier : 1;
  const oneHour = Math.min(Math.max(tokens.cacheWrite1h ?? 0, 0), tokens.cacheWrite);
  const fiveMinute = Math.max(tokens.cacheWrite - oneHour, 0);
  const { rate } = modelRate;
  return (tokens.input * rate.input
    + tokens.cacheRead * rate.cacheRead
    + fiveMinute * rate.cacheWrite5m
    + oneHour * rate.cacheWrite1h
    + tokens.output * rate.output) / 1e6 * multiplier;
}

/**
 * API-rate equivalent of Anthropic subscription usage. Long Haiku 5.5 prompts are derived from raw tokens because a
 * flat profile cost entry understates the documented 5x tier. Never cash spend.
 */
export function estimateAnthropicEquivalent(model: string | null, tokens: UsageTokens, serviceTier: string | null): number | null {
  const modelRate = rateFor("anthropic-credits", model);
  if (!modelRate || !standardTier(serviceTier)) return null;
  return fromRate(modelRate, tokens);
}

export function estimateGoEquivalent(model: string | null, tokens: UsageTokens): number | null {
  const rate = GO_RATES[baseModel(model)];
  return rate ? fromRate({ rate }, tokens) : null;
}

export type MeteredPrice = { cost_usd: number; cost_known: boolean; basis: ProviderCostBasis };

/**
 * Price one observed non-subscription call. A provider-reported estimate wins outright. A positive native total is an
 * OMP token-rate estimate and is kept, except the documented Haiku 5.5 long-prompt correction, which is derived from
 * raw usage rather than multiplying an already-flat amount. With no amount at all, a pinned rate prices the call and
 * is marked `token_estimate`. Anything left is `unpriced`, never zero-as-known.
 */
export function priceMeteredUsage(args: {
  provider: string;
  model: string | null;
  serviceTier: string | null;
  tokens: UsageTokens;
  /** Finite native `usage.cost.total` (0 is an explicit no-charge observation), or null when absent. */
  nativeCost: number | null;
  /** Provider-reported `usage.estimated_cost`, or null when absent. */
  reportedCost: number | null;
  /** True when the usage carried billable categories this accounting cannot fully price. */
  rich?: boolean;
}): MeteredPrice {
  const { provider, model, serviceTier, tokens } = args;
  if (!isMeteredProvider(provider)) return { cost_usd: 0, cost_known: false, basis: "unpriced" };
  if (args.reportedCost !== null) return { cost_usd: args.reportedCost, cost_known: true, basis: "provider_estimate" };

  const totalTokens = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  const modelRate = rateFor(provider, model);
  const tierOk = !isAnthropicProvider(provider) || standardTier(serviceTier);
  const longPrompt = Boolean(modelRate?.longPromptMultiplier) && promptTokens(tokens) > ANTHROPIC_LONG_PROMPT;

  if (args.rich && args.nativeCost !== null && args.nativeCost > 0) {
    // Richer native pricing exists for categories we cannot re-derive; keep it instead of dropping the extras.
    return { cost_usd: args.nativeCost, cost_known: true, basis: "token_estimate" };
  }
  if (args.nativeCost === 0) {
    if (totalTokens === 0) return { cost_usd: 0, cost_known: true, basis: "provider_estimate" };
    if (modelRate && tierOk) return { cost_usd: fromRate(modelRate, tokens), cost_known: true, basis: "token_estimate" };
    return { cost_usd: 0, cost_known: false, basis: "unpriced" };
  }
  if (longPrompt && tierOk && modelRate) {
    // A flat native estimate is the wrong basis above the documented long-prompt threshold.
    return { cost_usd: fromRate(modelRate, tokens), cost_known: true, basis: "token_estimate" };
  }
  if (args.nativeCost !== null && args.nativeCost > 0) return { cost_usd: args.nativeCost, cost_known: true, basis: "token_estimate" };
  // Without any native token evidence a rate cannot price the call; an empty error turn is unknown, not free.
  if (modelRate && tierOk && totalTokens > 0) return { cost_usd: fromRate(modelRate, tokens), cost_known: true, basis: "token_estimate" };
  return { cost_usd: 0, cost_known: false, basis: "unpriced" };
}

const emptyBucket = (): ProviderCostBucket => ({
  cost_usd: 0,
  cost_known: true,
  estimated: false,
  input_tokens: 0,
  output_tokens: 0,
  cache_tokens: 0,
  subscription_tokens: 0,
  subscription_cost_usd: 0,
});

const PROVIDER_IDS = "openrouter-flux|openrouter|deepinfra-flux|deepinfra|openscale-flux|openscale|refuseless-flux|refuseless|anthropic-credits|anthropic|claude-code|openai-codex|google-antigravity|xai-oauth|xai|openai|opencode-go";
const VERIFY_SOURCE = new RegExp(`^verify/.*?\\.(${PROVIDER_IDS})--(.+?)(?:\\.a\\d+)?\\.jsonl$`);

/** Provider/model named by a legacy source: `finder-work/<provider%2Fmodel>/...` or `verify/...<provider>--<model>.jsonl`. */
function encodedAttribution(source?: string): { provider: string; model: string | null } | null {
  if (!source) return null;
  const verify = VERIFY_SOURCE.exec(source);
  if (verify) return { provider: verify[1] ?? "", model: (verify[2] ?? "").replaceAll("--", "/") || null };
  const encoded = /^finder-work\/([^/]+)\//.exec(source)?.[1];
  if (!encoded) return null;
  let decoded = encoded;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    decoded = encoded.replaceAll("%2F", "/");
  }
  const [provider = "", ...model] = decoded.split("/");
  return { provider, model: model.length ? model.join("/") : null };
}

/**
 * Legacy rows (no persisted details) can still be attributed when their source/model explicitly names the model.
 * Absent model evidence stays `unknown`; an OpenRouter prefix alone never proves GLM.
 */
function legacyDetail(row: ProviderCostRow): ProviderUsageDetail {
  const encoded = encodedAttribution(row.source);
  let provider = "";
  let model: string | null = null;
  if (row.model) {
    const [head = "", ...rest] = row.model.split("/");
    provider = head;
    model = rest.length ? rest.join("/") : null;
  } else if (encoded) {
    provider = encoded.provider;
    model = encoded.model;
  }
  // Stage files are the bounded direct decision clients, never a review family; older rows carry only the source name.
  const stage = row.source === "triage.json" || row.source === "route.json" || /(?:^|\/)(?:triage|route)\.json$/.test(row.source ?? "");
  // An orchestrator row that billed cash can only be Anthropic credits (subscription calls report 0); zero cost stays unknown.
  if (!provider && /^orchestrator[./]/.test(row.source ?? "") && finite(row.cost_usd) > 0) provider = "anthropic-credits";
  const family = stage ? "other" : providerFamily(provider, model);
  if (stage) provider = "direct-api";
  const subscription = isSubscriptionProvider(provider);
  const cost = finite(row.cost_usd);
  const tokens = finite(row.input_tokens) + finite(row.output_tokens) + finite(row.cache_tokens);
  return {
    family,
    provider,
    model,
    response_id: null,
    occurred_at: null,
    outcome: "unknown",
    service_tier: null,
    input_tokens: finite(row.input_tokens),
    cache_read_tokens: finite(row.cache_tokens),
    cache_write_tokens: 0,
    output_tokens: finite(row.output_tokens),
    cost_usd: subscription ? 0 : cost,
    cost_known: row.cost_known,
    cost_basis: subscription ? "subscription" : cost > 0 || row.cost_known ? "token_estimate" : "unpriced",
    subscription_tokens: subscription ? tokens : 0,
    subscription_cost_usd: 0,
  };
}

function detailsOf(row: ProviderCostRow): { details: ProviderUsageDetail[]; observed: boolean } {
  const raw = row.provider_usage;
  if (Array.isArray(raw) && raw.length > 0) {
    const valid = raw.filter((detail): detail is ProviderUsageDetail => Boolean(detail) && typeof detail === "object" && typeof (detail as ProviderUsageDetail).family === "string");
    if (valid.length > 0) return { details: valid, observed: true };
  }
  return { details: [legacyDetail(row)], observed: false };
}

/**
 * Summarize the durable provider split. `complete` reports whether the job's current attempt is fully recorded and
 * terminal: when it is false every bucket is a lower bound, so a known subtotal is never presented as a complete
 * total. With no rows, the caller gets a zero summary only for complete evidence; otherwise it should present null.
 */
export function summarizeProviderCosts(rows: readonly ProviderCostRow[], complete = true): ProviderCostSummary {
  const buckets: Record<ProviderFamily, ProviderCostBucket> = {
    ds: emptyBucket(),
    glm: emptyBucket(),
    ant: emptyBucket(),
    other: emptyBucket(),
    unknown: emptyBucket(),
  };
  let legacyAnthropicUncertain = false;
  const go: ProviderCostSummary["opencode_go"] = { calls: 0, fallbacks: 0, equivalent_usd: 0, fallback_limits: [] };
  const cashRoutes = new Map<string, { family: ProviderFamily; provider: string; cost_usd: number; fallback: boolean }>();
  const destinations: Record<string, number> = {};
  for (const row of rows) {
    const resolved = detailsOf(row);
    const fallbackTargets = new Set(resolved.details.filter(detail => detail.provider === "opencode-go" && detail.fallback_to).map(detail => detail.fallback_to));
    for (const detail of resolved.details) {
      if (resolved.observed && detail.provider === "opencode-go") {
        go.calls++;
        go.equivalent_usd += detail.subscription_cost_usd;
        if (detail.outcome === "failed" && typeof detail.fallback_to === "string") {
          go.fallbacks++;
          go.fallback_limits.push(detail.fallback_limit ?? null);
          const destination = detail.fallback_to.split("/")[0]!;
          destinations[destination] = (destinations[destination] ?? 0) + 1;
        }
      }
      if (resolved.observed && detail.cost_usd > 0 && detail.provider) {
        const fallback = fallbackTargets.has(`${detail.provider}/${detail.model}`);
        const key = `${detail.family}/${detail.provider}/${fallback}`;
        const route = cashRoutes.get(key) ?? { family: detail.family, provider: detail.provider, cost_usd: 0, fallback };
        route.cost_usd += detail.cost_usd;
        cashRoutes.set(key, route);
      }
      const bucket = buckets[detail.family] ?? buckets.unknown;
      bucket.cost_usd += detail.cost_usd;
      bucket.cost_known = bucket.cost_known && detail.cost_known;
      if (detail.cost_basis === "token_estimate") bucket.estimated = true;
      bucket.input_tokens += detail.input_tokens;
      bucket.output_tokens += detail.output_tokens;
      bucket.cache_tokens += detail.cache_read_tokens + detail.cache_write_tokens;
      bucket.subscription_tokens += detail.subscription_tokens;
      bucket.subscription_cost_usd += detail.subscription_cost_usd;
    }
    // Without observed provider details, an Anthropic-family label cannot prove either access mode.
    if (!resolved.observed && resolved.details.some(detail => detail.family === "ant"
      && detail.provider !== "anthropic-credits"
      && detail.provider !== "anthropic"
      && !(detail.provider === "claude-code" && finite(row.cost_usd) === 0) && (
      detail.input_tokens + detail.output_tokens + detail.cache_read_tokens + detail.cache_write_tokens > 0
      || finite(row.cost_usd) > 0
      || !row.cost_known
    ))) legacyAnthropicUncertain = true;
  }
  const ant = buckets.ant;
  const observed = ant.subscription_tokens > 0 || ant.subscription_cost_usd > 0;
  // Unattributed spend (or an unpriced unknown category) could belong to DS/GLM/ANT; their zeroes are not "known zero".
  const attributionGap = buckets.unknown.cost_usd > 0 || !buckets.unknown.cost_known;
  if (attributionGap) for (const bucket of [buckets.ds, buckets.glm, buckets.ant]) bucket.cost_known = false;
  // Unattributed tokens could be Anthropic subscription usage, so only positive evidence allows a false Sub flag.
  const unknownUsage = buckets.unknown.input_tokens + buckets.unknown.output_tokens
    + buckets.unknown.cache_tokens + buckets.unknown.subscription_tokens;
  const subscriptionUnknown = unknownUsage > 0 || buckets.unknown.cost_usd > 0 || !buckets.unknown.cost_known;
  if (!complete) for (const bucket of Object.values(buckets)) bucket.cost_known = false;
  if (legacyAnthropicUncertain) ant.cost_known = false;
  return {
    ds: buckets.ds,
    glm: buckets.glm,
    ant,
    other: buckets.other,
    unknown: buckets.unknown,
    opencode_go: go,
    cash_routes: [...cashRoutes.values()],
    fallback_destinations: destinations,
    anthropic_subscription_used: observed ? true : complete && !subscriptionUnknown && !legacyAnthropicUncertain ? false : null,
  };
}
