import { describe, expect, test } from "bun:test";
import { llmModel } from "./models.ts";
import { cacheGroupKey, FINDER_PREAMBLE, requestBody } from "./request.ts";

const packet = "PACKET p0\n+func A() {}\n".repeat(50);
const lane = (name: string) => ({ system: FINDER_PREAMBLE, packet, suffix: `Find ${name} bugs.\n\nReturn only JSON for lane "${name}".` });

/** Serialized body up to and including the packet text: what the provider can serve from cache. */
function prefixOf(body: string): string {
  const packetJson = JSON.stringify(packet).slice(1, -1);
  const at = body.indexOf(packetJson);
  expect(at).toBeGreaterThan(0);
  return body.slice(0, at + packetJson.length);
}

// case: RECIPE-003
describe.each([
  ["anthropic/claude-haiku-5-5", "xhigh"],
  ["anthropic/claude-opus-5-5", "medium"],
  ["refuseless/deepseek-v4.1-flash-fast", "low"],
  ["refuseless/glm-5.3-flash-abliterated", "low"],
  ["anthropic-credits/claude-haiku-5-5", "high"],
  ["refuseless-flux/glm-5.3-flash-abliterated", "low"],
])("%s request body", (id, thinking) => {
  const model = llmModel(id);
  const key = cacheGroupKey(id, thinking, packet);
  const a = JSON.stringify(requestBody(model, thinking, lane("correctness"), key));
  const b = JSON.stringify(requestBody(model, thinking, lane("security"), key));

  test("two lanes are byte-identical up to and including the packet block, then differ", () => {
    const prefix = prefixOf(a);
    expect(prefixOf(b)).toBe(prefix);
    expect(b.startsWith(prefix)).toBe(true);
    expect(a).not.toBe(b);
    // The packet block's own closing bytes (cache_control for Anthropic) are shared too.
    const tail = (s: string) => s.slice(prefix.length, s.indexOf("Find", prefix.length));
    expect(tail(a)).toBe(tail(b));
  });
});

describe("cache markers", () => {
  test("Anthropic: system and packet carry cache_control, the lane block does not, and there are no tools", () => {
    const body = requestBody(llmModel("anthropic/claude-opus-5-5"), "medium", lane("correctness"), "k") as {
      system: { cache_control?: unknown }[];
      messages: { content: { text: string; cache_control?: unknown }[] }[];
      tools?: unknown;
      thinking?: unknown;
      output_config?: unknown;
    };
    expect(body.system[0]!.cache_control).toEqual({ type: "ephemeral" });
    const [packetBlock, laneBlock] = body.messages[0]!.content;
    expect(packetBlock!.text).toBe(packet);
    expect(packetBlock!.cache_control).toEqual({ type: "ephemeral" });
    expect(laneBlock!.cache_control).toBeUndefined();
    expect(body.tools).toBeUndefined();
    expect(body.thinking).toEqual({ type: "adaptive", display: "omitted" });
    expect(body.output_config).toEqual({ effort: "medium" });
  });

  test("OpenAI-compatible: prompt_cache_key is the cache group key; system, packet, lane in order", () => {
    const key = cacheGroupKey("refuseless-flux/deepseek-v4.1-flash-fast", "low", packet);
    const body = requestBody(llmModel("refuseless-flux/deepseek-v4.1-flash-fast"), "low", lane("correctness"), key) as {
      prompt_cache_key: string;
      reasoning_effort: string;
      messages: [{ role: string; content: string }, { content: { text: string }[] }];
    };
    expect(body.prompt_cache_key).toBe(key);
    expect(requestBody(llmModel("refuseless-flux/deepseek-v4.1-flash-fast"), "low", lane("correctness"), "")).not.toHaveProperty("prompt_cache_key");
    expect(body.reasoning_effort).toBe("low");
    expect(body.messages[0]).toEqual({ role: "system", content: FINDER_PREAMBLE });
    expect(body.messages[1].content.map(c => c.text)).toEqual([packet, lane("correctness").suffix]);
  });

  test("the cache key changes with model, thinking or packet, never with the lane", () => {
    const base = cacheGroupKey("m", "low", packet);
    expect(cacheGroupKey("m", "low", packet)).toBe(base);
    expect(cacheGroupKey("m2", "low", packet)).not.toBe(base);
    expect(cacheGroupKey("m", "high", packet)).not.toBe(base);
    expect(cacheGroupKey("m", "low", `${packet}x`)).not.toBe(base);
  });

  test("prompt_cache_key: same for sibling lanes of a group, different across packets and models, absent for Anthropic", () => {
    const refuseless = (id: string, pkt: string, name: string) => {
      const prompt = { ...lane(name), packet: pkt };
      return requestBody(llmModel(id), "low", prompt, cacheGroupKey(id, "low", pkt)) as { prompt_cache_key?: string };
    };
    const deepseek = "refuseless/deepseek-v4.1-flash-fast";
    const glm = "refuseless/glm-5.3-flash-abliterated";
    const key = refuseless(deepseek, packet, "correctness").prompt_cache_key!;
    expect(key.length).toBeLessThanOrEqual(200);
    expect(refuseless(deepseek, packet, "security").prompt_cache_key).toBe(key);
    expect(refuseless(deepseek, `${packet}other`, "correctness").prompt_cache_key).not.toBe(key);
    expect(refuseless(glm, packet, "correctness").prompt_cache_key).not.toBe(key);
    const opus = "anthropic-credits/claude-opus-5-5";
    expect(requestBody(llmModel(opus), "medium", lane("correctness"), cacheGroupKey(opus, "medium", packet))).not.toHaveProperty("prompt_cache_key");
  });

  test("an unsupported effort is refused", () => {
    expect(() => requestBody(llmModel("refuseless-flux/glm-5.3-flash-abliterated"), "medium", lane("x"), "k")).toThrow(/does not support thinking medium/);
  });
});
