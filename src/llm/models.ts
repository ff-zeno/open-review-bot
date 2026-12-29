/**
 * Direct-API model table for finder and direct-api agent calls.
 * Ships built-in starter entries for Refuseless (DeepSeek + GLM), Anthropic (Claude), xAI (Grok), and OpenAI,
 * and automatically merges any custom providers/models defined in `config/models.yml` and `config/models.local.yml`.
 * Prices are USD per 1M tokens.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../lib/config.ts";

export type LlmApi = "anthropic" | "openai";

export type ModelPrice = { input: number; cacheWrite5m: number; cacheRead: number; output: number };

export type LlmModel = {
  /** Config id, `provider/model`. */
  id: string;
  /** Provider segment written to usage logs (e.g. `anthropic`, `refuseless`, `xai`). */
  provider: string;
  api: LlmApi;
  /** Model id sent to the provider. */
  apiModel: string;
  baseUrl: string;
  /** Primary environment variable holding the API key; never the key itself. */
  keyEnv: string;
  /** Optional fallback env var name (e.g. legacy `FLUX_REVIEW_*` names). */
  fallbackKeyEnv?: string;
  price: ModelPrice;
  /** Prompt (input + cache read + cache write) above this is billed at `longPromptMultiplier`. */
  longPrompt?: { threshold: number; multiplier: number };
  contextWindow: number;
  /** Provider's maximum output tokens. */
  maxOutput: number;
  /** Output limit sent with each request. */
  requestMaxTokens: number;
  efforts: readonly string[];
  /** Optional extra top-level JSON body fields (e.g. OpenRouter `provider` routing). */
  extraBody?: Record<string, unknown>;
};

const ANTHROPIC = {
  provider: "anthropic",
  api: "anthropic",
  baseUrl: "https://api.anthropic.com",
  keyEnv: "ANTHROPIC_API_KEY",
  fallbackKeyEnv: "FLUX_REVIEW_ANTHROPIC_API_KEY",
} as const;
const ANTHROPIC_LEGACY = { ...ANTHROPIC, provider: "anthropic-credits" } as const;
const REFUSELESS = {
  provider: "refuseless",
  api: "openai",
  baseUrl: "https://api.refuseless.com/v1",
  keyEnv: "REFUSELESS_API_KEY",
  fallbackKeyEnv: "FLUX_REVIEW_REFUSELESS_API_KEY",
} as const;
const REFUSELESS_LEGACY = { ...REFUSELESS, provider: "refuseless-flux" } as const;
const XAI = { provider: "xai", api: "openai", baseUrl: "https://api.x.ai/v1", keyEnv: "XAI_API_KEY" } as const;
const OPENAI = { provider: "openai", api: "openai", baseUrl: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY" } as const;

const ANTHROPIC_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const REFUSELESS_EFFORTS = ["low", "high", "max"] as const;
const STANDARD_EFFORTS = ["low", "medium", "high"] as const;

const DEFAULT_ENTRIES: LlmModel[] = [
  // Anthropic (primary + legacy `anthropic-credits/*` aliases)
  { ...ANTHROPIC, id: "anthropic/claude-opus-5-5", apiModel: "claude-opus-5-5", price: { input: 4, cacheWrite5m: 5, cacheRead: 0.2, output: 20 }, contextWindow: 200_000, maxOutput: 128_000, requestMaxTokens: 128_000, efforts: ANTHROPIC_EFFORTS },
  { ...ANTHROPIC, id: "anthropic/claude-sonnet-5-5", apiModel: "claude-sonnet-5-5", price: { input: 2, cacheWrite5m: 2.5, cacheRead: 0.1, output: 10 }, contextWindow: 200_000, maxOutput: 64_000, requestMaxTokens: 64_000, efforts: ANTHROPIC_EFFORTS },
  { ...ANTHROPIC, id: "anthropic/claude-haiku-5-5", apiModel: "claude-haiku-5-5", price: { input: 0.1, cacheWrite5m: 0.125, cacheRead: 0.01, output: 0.5 }, longPrompt: { threshold: 100_000, multiplier: 5 }, contextWindow: 200_000, maxOutput: 64_000, requestMaxTokens: 64_000, efforts: ANTHROPIC_EFFORTS },
  { ...ANTHROPIC_LEGACY, id: "anthropic-credits/claude-opus-5-5", apiModel: "claude-opus-5-5", price: { input: 4, cacheWrite5m: 5, cacheRead: 0.2, output: 20 }, contextWindow: 200_000, maxOutput: 128_000, requestMaxTokens: 128_000, efforts: ANTHROPIC_EFFORTS },
  { ...ANTHROPIC_LEGACY, id: "anthropic-credits/claude-sonnet-5-5", apiModel: "claude-sonnet-5-5", price: { input: 2, cacheWrite5m: 2.5, cacheRead: 0.1, output: 10 }, contextWindow: 200_000, maxOutput: 64_000, requestMaxTokens: 64_000, efforts: ANTHROPIC_EFFORTS },
  { ...ANTHROPIC_LEGACY, id: "anthropic-credits/claude-haiku-5-5", apiModel: "claude-haiku-5-5", price: { input: 0.1, cacheWrite5m: 0.125, cacheRead: 0.01, output: 0.5 }, longPrompt: { threshold: 100_000, multiplier: 5 }, contextWindow: 200_000, maxOutput: 64_000, requestMaxTokens: 64_000, efforts: ANTHROPIC_EFFORTS },
  // Refuseless (default DeepSeek & GLM provider + legacy `refuseless-flux/*` aliases)
  { ...REFUSELESS, id: "refuseless/deepseek-v4.1-flash-fast", apiModel: "deepseek-v4.1-flash-fast", price: { input: 0.01, cacheWrite5m: 0, cacheRead: 0.002, output: 0.08 }, contextWindow: 1_048_576, maxOutput: 262_144, requestMaxTokens: 128_000, efforts: REFUSELESS_EFFORTS },
  // deepseek-v4.1-flash-1214: prices and limits from GET /v1/models (2026-12-16).
  { ...REFUSELESS, id: "refuseless/deepseek-v4.1-flash-1214", apiModel: "deepseek-v4.1-flash-1214", price: { input: 0.04, cacheWrite5m: 0, cacheRead: 0.003, output: 0.12 }, contextWindow: 1_048_576, maxOutput: 131_072, requestMaxTokens: 64_000, efforts: REFUSELESS_EFFORTS },
  { ...REFUSELESS, id: "refuseless/glm-5.3-flash-abliterated", apiModel: "glm-5.3-flash-abliterated", price: { input: 0.12, cacheWrite5m: 0, cacheRead: 0.025, output: 0.5 }, contextWindow: 1_048_576, maxOutput: 131_072, requestMaxTokens: 64_000, efforts: REFUSELESS_EFFORTS },
  { ...REFUSELESS_LEGACY, id: "refuseless-flux/deepseek-v4.1-flash-fast", apiModel: "deepseek-v4.1-flash-fast", price: { input: 0.01, cacheWrite5m: 0, cacheRead: 0.002, output: 0.08 }, contextWindow: 1_048_576, maxOutput: 262_144, requestMaxTokens: 128_000, efforts: REFUSELESS_EFFORTS },
  { ...REFUSELESS_LEGACY, id: "refuseless-flux/deepseek-v4.1-flash-1214", apiModel: "deepseek-v4.1-flash-1214", price: { input: 0.04, cacheWrite5m: 0, cacheRead: 0.003, output: 0.12 }, contextWindow: 1_048_576, maxOutput: 131_072, requestMaxTokens: 64_000, efforts: REFUSELESS_EFFORTS },
  { ...REFUSELESS_LEGACY, id: "refuseless-flux/glm-5.3-flash-abliterated", apiModel: "glm-5.3-flash-abliterated", price: { input: 0.12, cacheWrite5m: 0, cacheRead: 0.025, output: 0.5 }, contextWindow: 1_048_576, maxOutput: 131_072, requestMaxTokens: 64_000, efforts: REFUSELESS_EFFORTS },
  { ...REFUSELESS_LEGACY, id: "refuseless-flux/minimax-m3.1-flash", apiModel: "minimax-m3.1-flash", price: { input: 0.02, cacheWrite5m: 0, cacheRead: 0.002, output: 0.08 }, contextWindow: 1_048_576, maxOutput: 512_000, requestMaxTokens: 64_000, efforts: REFUSELESS_EFFORTS },
  // xAI (Grok) and OpenAI
  { ...XAI, id: "xai/grok-4.6", apiModel: "grok-4.6", price: { input: 3, cacheWrite5m: 0, cacheRead: 0.75, output: 15 }, contextWindow: 256_000, maxOutput: 64_000, requestMaxTokens: 64_000, efforts: STANDARD_EFFORTS },
  { ...OPENAI, id: "openai/gpt-6.1-sol", apiModel: "gpt-6.1-sol", price: { input: 2.5, cacheWrite5m: 0, cacheRead: 0.625, output: 10 }, contextWindow: 256_000, maxOutput: 64_000, requestMaxTokens: 64_000, efforts: STANDARD_EFFORTS },
];

type RawProviderFile = {
  providers?: Record<string, {
    api?: LlmApi;
    base_url?: string;
    key_env?: string;
    fallback_key_env?: string;
    models?: Record<string, {
      api_model?: string;
      price?: Partial<ModelPrice>;
      long_prompt?: { threshold: number; multiplier: number };
      context_window?: number;
      max_output?: number;
      request_max_tokens?: number;
      efforts?: string[];
      extra_body?: Record<string, unknown>;
    }>;
  }>;
};

function parseModelsYaml(path: string): LlmModel[] {
  if (!existsSync(path)) return [];
  const parsed = Bun.YAML.parse(readFileSync(path, "utf8")) as RawProviderFile | null;
  if (!parsed || typeof parsed !== "object" || !parsed.providers) return [];
  const out: LlmModel[] = [];
  for (const [provider, p] of Object.entries(parsed.providers)) {
    if (!p || typeof p !== "object" || !p.models) continue;
    const api: LlmApi = p.api === "anthropic" ? "anthropic" : "openai";
    const baseUrl = String(p.base_url ?? "").replace(/\/$/, "");
    const keyEnv = String(p.key_env ?? "");
    if (!baseUrl || !keyEnv) continue;
    for (const [modelKey, m] of Object.entries(p.models)) {
      if (!m || typeof m !== "object") continue;
      const maxOutput = m.max_output ?? 64_000;
      out.push({
        id: `${provider}/${modelKey}`,
        provider,
        api,
        apiModel: m.api_model ?? modelKey,
        baseUrl,
        keyEnv,
        ...(p.fallback_key_env ? { fallbackKeyEnv: p.fallback_key_env } : {}),
        price: {
          input: m.price?.input ?? 0,
          cacheWrite5m: m.price?.cacheWrite5m ?? 0,
          cacheRead: m.price?.cacheRead ?? 0,
          output: m.price?.output ?? 0,
        },
        ...(m.long_prompt ? { longPrompt: m.long_prompt } : {}),
        contextWindow: m.context_window ?? 200_000,
        maxOutput,
        requestMaxTokens: m.request_max_tokens ?? Math.min(maxOutput, 64_000),
        efforts: m.efforts ?? STANDARD_EFFORTS,
        ...(m.extra_body ? { extraBody: m.extra_body } : {}),
      });
    }
  }
  return out;
}

function buildModelTable(root = ROOT): Record<string, LlmModel> {
  const table: Record<string, LlmModel> = Object.fromEntries(DEFAULT_ENTRIES.map(m => [m.id, m]));
  for (const file of [join(root, "config/models.yml"), join(root, "config/models.local.yml")]) {
    for (const m of parseModelsYaml(file)) table[m.id] = m;
  }
  return table;
}

let modelTable: Record<string, LlmModel> = buildModelTable();

/** Exported table of built-in + configured models. */
export const LLM_MODELS: Readonly<Record<string, LlmModel>> = new Proxy({} as Record<string, LlmModel>, {
  get: (_t, prop) => (typeof prop === "string" ? modelTable[prop] : undefined),
  ownKeys: () => Object.keys(modelTable),
  getOwnPropertyDescriptor: (_t, prop) => (typeof prop === "string" && prop in modelTable ? { configurable: true, enumerable: true, value: modelTable[prop] } : undefined),
});

/** Reload models from `config/models.yml` and `config/models.local.yml` (useful in tests). */
export function reloadModels(root = ROOT): Readonly<Record<string, LlmModel>> {
  modelTable = buildModelTable(root);
  return modelTable;
}

export function llmModel(id: string): LlmModel {
  const model = modelTable[id];
  if (!model) throw new Error(`no direct-API model table entry for ${id} (define it in config/models.yml)`);
  return model;
}

/** Resolve API key from environment using `keyEnv` then optional `fallbackKeyEnv`. */
export function resolveApiKey(model: LlmModel, env: Record<string, string | undefined> = process.env): string | undefined {
  return env[model.keyEnv] || (model.fallbackKeyEnv ? env[model.fallbackKeyEnv] : undefined);
}
export type LlmUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { total: number; input: number; output: number; cacheRead: number; cacheWrite: number };
};

/** Usage with cost from the table. `input` is uncached prompt tokens only. */
export function priceUsage(model: LlmModel, tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }): LlmUsage {
  const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  const k = (model.longPrompt && prompt > model.longPrompt.threshold ? model.longPrompt.multiplier : 1) / 1e6;
  const cost = {
    input: tokens.input * model.price.input * k,
    output: tokens.output * model.price.output * k,
    cacheRead: tokens.cacheRead * model.price.cacheRead * k,
    cacheWrite: tokens.cacheWrite * model.price.cacheWrite5m * k,
    total: 0,
  };
  cost.total = cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
  return { ...tokens, totalTokens: prompt + tokens.output, cost };
}
