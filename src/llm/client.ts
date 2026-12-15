import { llmModel, priceUsage, resolveApiKey, type LlmModel, type LlmUsage } from "./models.ts";
import { requestBody, type FinderPrompt } from "./request.ts";

export type LlmRequest = {
  /** Config id, `provider/model`. */
  model: string;
  thinking: string | null;
  prompt: FinderPrompt;
  cacheKey: string;
  signal?: AbortSignal;
  /** Total limit for the call. */
  timeoutMs: number;
  /** Abort when the stream sends no bytes this long; unset disables it. */
  idleTimeoutMs?: number;
  /**
   * Called once when the provider has read the whole prompt, so it can serve this prefix from cache: Anthropic
   * `message_start`, or the first non-empty delta of an OpenAI-compatible stream (sent only after prefill).
   */
  onPrefixReady?: () => void;
};

export type LlmResult = {
  provider: string;
  /** Provider model id, without the provider segment. */
  model: string;
  text: string;
  stopReason: "stop" | "length" | "error" | "aborted";
  errorMessage?: string;
  status?: number;
  retryAfterMs?: number;
  timedOut: boolean;
  stalled: boolean;
  usage: LlmUsage;
  responseId?: string;
  startedAt: number;
  completedAt: number;
};

export type LlmDeps = { fetch?: typeof fetch; env?: Record<string, string | undefined> };
export type LlmCall = (req: LlmRequest, deps?: LlmDeps) => Promise<LlmResult>;

type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number };
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

function retryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

function errorText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const o = value as { message?: unknown; error?: unknown };
    if (typeof o.message === "string") return o.message;
    if (o.error !== undefined) return errorText(o.error);
  }
  return JSON.stringify(value);
}

/** Server-sent events: yields each event's `data` with its `event` name. */
async function* sse(body: ReadableStream<Uint8Array>, onBytes: () => void): AsyncGenerator<{ event: string; data: string }> {
  const decoder = new TextDecoder();
  let buf = "";
  let event = "";
  let data: string[] = [];
  for await (const chunk of body) {
    onBytes();
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (line === "") {
        if (data.length > 0) yield { event, data: data.join("\n") };
        event = "";
        data = [];
      } else if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
  }
  if (data.length > 0) yield { event, data: data.join("\n") };
}

type StreamState = { text: string; tokens: Tokens; stop: LlmResult["stopReason"]; error?: string; responseId?: string };

function anthropicEvent(state: StreamState, ev: Record<string, any>, onStart: (() => void) | undefined): void {
  switch (ev.type) {
    case "message_start": {
      const u = ev.message?.usage ?? {};
      state.responseId = ev.message?.id;
      state.tokens.input = num(u.input_tokens);
      state.tokens.cacheRead = num(u.cache_read_input_tokens);
      state.tokens.cacheWrite = num(u.cache_creation_input_tokens);
      state.tokens.output = num(u.output_tokens);
      onStart?.();
      break;
    }
    case "content_block_delta":
      if (ev.delta?.type === "text_delta" && typeof ev.delta.text === "string") state.text += ev.delta.text;
      break;
    case "message_delta": {
      const u = ev.usage ?? {};
      if (u.output_tokens != null) state.tokens.output = num(u.output_tokens);
      if (u.input_tokens != null) state.tokens.input = num(u.input_tokens);
      if (u.cache_read_input_tokens != null) state.tokens.cacheRead = num(u.cache_read_input_tokens);
      if (u.cache_creation_input_tokens != null) state.tokens.cacheWrite = num(u.cache_creation_input_tokens);
      const r = ev.delta?.stop_reason;
      if (r === "max_tokens") state.stop = "length";
      else if (typeof r === "string") state.stop = "stop";
      break;
    }
    case "error":
      state.stop = "error";
      state.error = errorText(ev.error ?? ev);
      break;
  }
}

function openaiEvent(state: StreamState, ev: Record<string, any>, onReady: (() => void) | undefined): void {
  if (ev.error) {
    state.stop = "error";
    state.error = errorText(ev.error);
    return;
  }
  if (typeof ev.id === "string") state.responseId ??= ev.id;
  const choice = ev.choices?.[0];
  // A gateway may send an empty role chunk before prefill ends; the first generated token comes after it.
  const delta = choice?.delta;
  if (delta?.content || delta?.reasoning_content || delta?.tool_calls?.length) onReady?.();
  if (typeof choice?.delta?.content === "string") state.text += choice.delta.content;
  if (choice?.finish_reason === "length") state.stop = "length";
  else if (typeof choice?.finish_reason === "string") state.stop = "stop";
  const u = ev.usage;
  if (u && typeof u === "object") {
    // OpenAI-compatible prompt_tokens include cached tokens; DeepSeek-style servers report prompt_cache_hit_tokens.
    const cached = num(u.prompt_tokens_details?.cached_tokens) || num(u.prompt_cache_hit_tokens);
    state.tokens.cacheRead = cached;
    state.tokens.input = Math.max(0, num(u.prompt_tokens) - cached);
    state.tokens.output = num(u.completion_tokens);
  }
}

/** One streaming call. Never throws for provider, network or limit failures: they come back as `stopReason`. */
export const callModel: LlmCall = async (req, deps = {}) => {
  const model: LlmModel = llmModel(req.model);
  const startedAt = Date.now();
  const state: StreamState = { text: "", tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, stop: "error" };
  const done = (extra: Partial<LlmResult> = {}): LlmResult => ({
    provider: model.provider,
    model: model.apiModel,
    text: state.text,
    stopReason: state.stop,
    ...(state.error ? { errorMessage: state.error } : {}),
    timedOut: false,
    stalled: false,
    usage: priceUsage(model, state.tokens),
    ...(state.responseId ? { responseId: state.responseId } : {}),
    startedAt,
    completedAt: Date.now(),
    ...extra,
  });
  const key = resolveApiKey(model, deps.env ?? process.env);
  if (!key) {
    state.error = `missing API key: environment variable ${model.keyEnv} is not set`;
    return done();
  }
  const body = JSON.stringify(requestBody(model, req.thinking, req.prompt, req.cacheKey));
  let readyFired = false;
  const onReady = req.onPrefixReady && (() => {
    if (readyFired) return;
    readyFired = true;
    req.onPrefixReady!();
  });
  const ctl = new AbortController();
  let why: "timeout" | "stall" | "signal" | null = null;
  const abort = (reason: typeof why) => { why ??= reason; ctl.abort(); };
  const onSignal = () => abort("signal");
  if (req.signal?.aborted) abort("signal");
  req.signal?.addEventListener("abort", onSignal, { once: true });
  const total = setTimeout(() => abort("timeout"), req.timeoutMs);
  let idle: ReturnType<typeof setTimeout> | undefined;
  const touch = () => {
    if (req.idleTimeoutMs == null) return;
    clearTimeout(idle);
    idle = setTimeout(() => abort("stall"), req.idleTimeoutMs);
  };
  touch();
  try {
    const url = model.api === "anthropic" ? `${model.baseUrl}/v1/messages` : `${model.baseUrl}/chat/completions`;
    const headers: Record<string, string> = model.api === "anthropic"
      ? { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" }
      : { "content-type": "application/json", authorization: `Bearer ${key}` };
    const res = await (deps.fetch ?? fetch)(url, { method: "POST", headers, body, signal: ctl.signal });
    touch();
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      let message = text;
      try { message = errorText(JSON.parse(text)); } catch { /* plain text body */ }
      state.error = `${res.status} ${message}`.slice(0, 2000);
      const after = retryAfterMs(res.headers);
      return done({ status: res.status, ...(after != null ? { retryAfterMs: after } : {}) });
    }
    for await (const { data } of sse(res.body, touch)) {
      if (data === "[DONE]") continue;
      let ev: Record<string, any>;
      try { ev = JSON.parse(data); } catch { continue; }
      if (model.api === "anthropic") anthropicEvent(state, ev, onReady);
      else openaiEvent(state, ev, onReady);
    }
    if (state.stop === "error" && !state.error) state.error = "stream ended without a stop reason";
    return done();
  } catch (e) {
    if (why) {
      state.stop = "aborted";
      state.error = why === "stall" ? "stream stalled" : why === "timeout" ? "timeout" : "aborted";
      return done({ timedOut: why !== "signal", stalled: why === "stall" });
    }
    state.stop = "error";
    state.error = `network error: ${e instanceof Error ? e.message : String(e)}`;
    return done();
  } finally {
    clearTimeout(total);
    clearTimeout(idle);
    req.signal?.removeEventListener("abort", onSignal);
  }
};
