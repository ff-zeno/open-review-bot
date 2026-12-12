/** OMP's before_provider_request hook returns a replacement wire payload. */
type Payload = Record<string, unknown>;
type ExtensionApi = {
  on(event: "before_provider_request", handler: (
    event: { payload: unknown },
    ctx: { model?: { provider?: string } },
  ) => Payload | undefined): void;
};

export default function outputCap(pi: ExtensionApi): void {
  const cap = Number(process.env.OPEN_REVIEW_BOT_MAX_OUTPUT_TOKENS ?? process.env.FLUX_REVIEW_OPENROUTER_MAX_OUTPUT_TOKENS);
  if (!Number.isSafeInteger(cap) || cap < 1) throw new Error("invalid OpenRouter output token cap");
  pi.on("before_provider_request", (event, ctx) => {
    if (!/^(?:openrouter(?:-|$)|deepinfra(?:-flux)?$|openscale(?:-flux)?$|refuseless(?:-flux)?$)/.test(ctx.model?.provider ?? "")) return;
    const payload = event.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
    const body = payload as Payload;
    // OMP's OpenAI-compatible providers select either spelling via maxTokensField.
    // Never raise a model's lower limit; both providers count reasoning in this allowance.
    const keys = ["max_tokens", "max_completion_tokens"].filter(key => key in body);
    for (const key of keys.length ? keys : ["max_tokens"]) {
      const current = body[key];
      body[key] = typeof current === "number" && current > 0 ? Math.min(current, cap) : cap;
    }
    return body;
  });
}
