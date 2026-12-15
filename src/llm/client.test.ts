import { describe, expect, test } from "bun:test";
import { callModel, type LlmRequest } from "./client.ts";
import { FINDER_PREAMBLE } from "./request.ts";

const env = { FLUX_REVIEW_ANTHROPIC_API_KEY: "test-anthropic", FLUX_REVIEW_REFUSELESS_API_KEY: "test-refuseless" };
const prompt = { system: FINDER_PREAMBLE, packet: "PACKET", suffix: "lane" };

function sseBody(events: unknown[], named = false): string {
  return events.map(e => `${named ? `event: ${(e as { type: string }).type}\n` : ""}data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("");
}

/** A fetch that answers with `body`, split into small chunks the way a network delivers them. */
function fakeFetch(body: string, init: ResponseInit = { status: 200 }, seen: { url?: string; headers?: Record<string, string>; body?: string } = {}): typeof fetch {
  return (async (url: string, req: RequestInit) => {
    seen.url = url;
    seen.headers = req.headers as Record<string, string>;
    seen.body = req.body as string;
    const bytes = new TextEncoder().encode(body);
    const stream = new ReadableStream<Uint8Array>({
      start(ctl) {
        for (let i = 0; i < bytes.length; i += 37) ctl.enqueue(bytes.slice(i, i + 37));
        ctl.close();
      },
    });
    return new Response(stream, init);
  }) as unknown as typeof fetch;
}

const req = (model: string, over: Partial<LlmRequest> = {}): LlmRequest => ({ model, thinking: "low", prompt, cacheKey: "ck", timeoutMs: 5_000, ...over });

// Recorded shape of an Anthropic Messages stream (event names and usage fields as the API sends them).
const ANTHROPIC_STREAM = sseBody([
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], usage: { input_tokens: 100, cache_creation_input_tokens: 2000, cache_read_input_tokens: 3000, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "ping" },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "{\"findings\"" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: ":[]}" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 50 } },
  { type: "message_stop" },
], true);

// Recorded shape of a Refuseless (OpenAI-compatible) stream with a final usage chunk.
const OPENAI_STREAM = sseBody([
  { id: "chatcmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "thinking" }, finish_reason: null }] },
  { id: "chatcmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "{\"findings\":" }, finish_reason: null }] },
  { id: "chatcmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "[]}" }, finish_reason: "stop" }] },
  { id: "chatcmpl-1", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 5000, completion_tokens: 200, total_tokens: 5200, prompt_tokens_details: { cached_tokens: 4000 } } },
  "[DONE]",
]);

describe("callModel", () => {
  test("Anthropic stream: text, message_start readiness, cached and uncached counts and cost", async () => {
    let started = 0;
    const seen: { url?: string; headers?: Record<string, string>; body?: string } = {};
    const res = await callModel(req("anthropic-credits/claude-haiku-5-5", { thinking: "high", onPrefixReady: () => started++ }), { fetch: fakeFetch(ANTHROPIC_STREAM, { status: 200 }, seen), env });
    expect(seen.url).toBe("https://api.anthropic.com/v1/messages");
    expect(seen.headers?.["anthropic-version"]).toBe("2023-06-01");
    expect(started).toBe(1);
    expect(res).toMatchObject({ provider: "anthropic-credits", model: "claude-haiku-5-5", text: "{\"findings\":[]}", stopReason: "stop", responseId: "msg_1" });
    expect(res.usage).toMatchObject({ input: 100, cacheWrite: 2000, cacheRead: 3000, output: 50 });
    // Haiku: input 0.1, cache write 0.125, cache read 0.01, output 0.5 USD per 1M.
    expect(res.usage.cost.total).toBeCloseTo((100 * 0.1 + 2000 * 0.125 + 3000 * 0.01 + 50 * 0.5) / 1e6, 12);
  });

  test("OpenAI-compatible stream: cached tokens split from prompt tokens; reasoning is not answer text", async () => {
    const seen: { url?: string; body?: string } = {};
    const res = await callModel(req("refuseless-flux/glm-5.3-flash-abliterated"), { fetch: fakeFetch(OPENAI_STREAM, { status: 200 }, seen), env });
    expect(seen.url).toBe("https://api.refuseless.com/v1/chat/completions");
    expect(JSON.parse(seen.body!).prompt_cache_key).toBe("ck");
    expect(res).toMatchObject({ provider: "refuseless-flux", model: "glm-5.3-flash-abliterated", text: "{\"findings\":[]}", stopReason: "stop" });
    expect(res.usage).toMatchObject({ input: 1000, cacheRead: 4000, cacheWrite: 0, output: 200 });
    expect(res.usage.cost.total).toBeCloseTo((1000 * 0.12 + 4000 * 0.025 + 200 * 0.5) / 1e6, 12);
  });

  test("OpenAI-compatible stream: prefix ready fires once, on the first generated token, not on an empty role chunk", async () => {
    const stream = sseBody([
      { id: "chatcmpl-2", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] },
      { id: "chatcmpl-2", object: "chat.completion.chunk", choices: [{ index: 0, delta: { reasoning_content: "hm" }, finish_reason: null }] },
      { id: "chatcmpl-2", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "{}" }, finish_reason: "stop" }] },
      "[DONE]",
    ]);
    const events: string[] = [];
    const res = await callModel(req("refuseless-flux/glm-5.3-flash-abliterated", { onPrefixReady: () => events.push("ready") }), { fetch: fakeFetch(stream), env });
    expect(res.stopReason).toBe("stop");
    expect(events).toEqual(["ready"]);
    const early = sseBody([{ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: "stop" }] }, "[DONE]"]);
    let fired = 0;
    await callModel(req("refuseless-flux/glm-5.3-flash-abliterated", { onPrefixReady: () => fired++ }), { fetch: fakeFetch(early), env });
    expect(fired).toBe(0);
  });

  test("max_tokens maps to length", async () => {
    const stream = ANTHROPIC_STREAM.replace("end_turn", "max_tokens");
    const res = await callModel(req("anthropic-credits/claude-opus-5-5"), { fetch: fakeFetch(stream), env });
    expect(res.stopReason).toBe("length");
  });

  test("a stream that goes silent is aborted at the stall limit", async () => {
    const silent = (async (_url: string, init: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(ctl) {
          ctl.enqueue(new TextEncoder().encode(": keepalive\n\n"));
          init.signal?.addEventListener("abort", () => ctl.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(stream);
    }) as unknown as typeof fetch;
    const t0 = performance.now();
    const res = await callModel(req("refuseless-flux/deepseek-v4.1-flash-fast", { idleTimeoutMs: 50 }), { fetch: silent, env });
    expect(res).toMatchObject({ stopReason: "aborted", timedOut: true, stalled: true, errorMessage: "stream stalled" });
    expect(performance.now() - t0).toBeLessThan(2_000);
  });

  test("HTTP errors keep status, message and retry-after; a missing key never fetches", async () => {
    const res = await callModel(req("anthropic-credits/claude-haiku-5-5"), {
      fetch: fakeFetch(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } }), { status: 429, headers: { "retry-after": "3" } }),
      env,
    });
    expect(res).toMatchObject({ stopReason: "error", status: 429, retryAfterMs: 3000, errorMessage: "429 slow down" });
    let called = false;
    const missing = await callModel(req("anthropic-credits/claude-haiku-5-5"), { fetch: (async () => { called = true; }) as unknown as typeof fetch, env: {} });
    expect(called).toBe(false);
    expect(missing.errorMessage).toContain("ANTHROPIC_API_KEY");
  });
});
