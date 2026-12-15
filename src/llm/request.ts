import { createHash } from "node:crypto";
import type { LlmModel } from "./models.ts";

/** One finder request: a fixed system preamble, the packet (shared by every lane), then the lane's own text. */
export type FinderPrompt = { system: string; packet: string; suffix: string };

/**
 * System prompt for every finder call. Same bytes for every model, packet, lane and run: it must never carry
 * per-lane or per-run data (paths, timestamps, IDs), or the cached prefix stops matching.
 */
export const FINDER_PREAMBLE = [
  "You are a code review finder. You review one packet of a pull request diff with its related code.",
  "You have no tools: everything you may rely on is in the packet. Do not guess about code the packet does not show.",
  "The user message holds the packet first, then the lane instructions. Follow the lane instructions and answer with only the JSON object they ask for.",
].join("\n");

/** Cache group key: one per model, thinking level and packet text. Scheduler, request builder and metrics share it. */
export function cacheGroupKey(model: string, thinking: string | null, packet: string): string {
  return createHash("sha256").update(`${model}\0${thinking ?? ""}\0${packet}`).digest("hex");
}

function effortOf(model: LlmModel, thinking: string | null): string | null {
  if (thinking == null || thinking === "off") return null;
  if (!model.efforts.includes(thinking)) throw new Error(`${model.id} does not support thinking ${thinking} (supported: ${model.efforts.join(", ")})`);
  return thinking;
}

/**
 * Anthropic Messages body. Two breakpoints: the system preamble (shared by every packet and lane of the model) and the
 * packet block (shared by every lane of the packet). The lane block has none. Key order is fixed so two lanes
 * serialize byte-identically up to the end of the packet block.
 */
export function anthropicBody(model: LlmModel, thinking: string | null, prompt: FinderPrompt): Record<string, unknown> {
  const effort = effortOf(model, thinking);
  return {
    model: model.apiModel,
    max_tokens: model.requestMaxTokens,
    stream: true,
    ...(effort ? { thinking: { type: "adaptive", display: "omitted" }, output_config: { effort } } : {}),
    system: [{ type: "text", text: prompt.system, cache_control: { type: "ephemeral" } }],
    messages: [{
      role: "user",
      content: [
        { type: "text", text: prompt.packet, cache_control: { type: "ephemeral" } },
        { type: "text", text: prompt.suffix },
      ],
    }],
  };
}

/** OpenAI-compatible body (Refuseless, OpenRouter, xAI, DeepInfra, etc.): same order, and `prompt_cache_key` routes every lane to the primed prefix. */
export function openaiBody(model: LlmModel, thinking: string | null, prompt: FinderPrompt, cacheKey: string): Record<string, unknown> {
  const effort = effortOf(model, thinking);
  return {
    ...(model.extraBody ?? {}),
    model: model.apiModel,
    stream: true,
    stream_options: { include_usage: true },
    store: false,
    max_completion_tokens: model.requestMaxTokens,
    ...(effort ? { reasoning_effort: effort } : {}),
    ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
    messages: [
      { role: "system", content: prompt.system },
      { role: "user", content: [{ type: "text", text: prompt.packet }, { type: "text", text: prompt.suffix }] },
    ],
  };
}

export function requestBody(model: LlmModel, thinking: string | null, prompt: FinderPrompt, cacheKey: string): Record<string, unknown> {
  return model.api === "anthropic" ? anthropicBody(model, thinking, prompt) : openaiBody(model, thinking, prompt, cacheKey);
}
