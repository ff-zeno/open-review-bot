import { isCreditExhaustionError } from "./anthropic-credit-error.ts";

function events(stdout: string): Record<string, any>[] {
  return stdout.split("\n").flatMap(line => {
    try { const event = JSON.parse(line); return event && typeof event === "object" ? [event] : []; }
    catch { return []; }
  });
}

/** A finalized assistant turn supersedes earlier failed attempts; newer stream failures remain terminal. */
function latestProviderFailure(stdout: string): { error: unknown; status?: unknown } | undefined {
  for (const event of events(stdout).reverse()) {
    if (event.type === "message_end" && event.message?.role === "assistant") {
      const message = event.message;
      if (message.stopReason === "error" || (message.stopReason == null && message.errorMessage)) {
        return { error: message.errorMessage || message.error || "provider error", status: message.errorStatus };
      }
      return undefined;
    }
    if (event.type === "message_update" && event.assistantMessageEvent?.type === "error") {
      const error = event.assistantMessageEvent.error;
      return { error: error ?? "provider stream error", status: error?.errorStatus ?? error?.status };
    }
    if (event.type === "error") return { error: event.error ?? "provider error", status: event.error?.status };
  }
  return undefined;
}

/** Terminal provider errors invalidate partial model text even when OMP exits zero. */
export function terminalProviderError(stdout: string): string | undefined {
  const failure = latestProviderFailure(stdout)?.error;
  if (failure == null) return undefined;
  if (typeof failure === "string") return failure;
  if (typeof failure === "object" && "errorMessage" in failure && typeof failure.errorMessage === "string") return failure.errorMessage;
  return JSON.stringify(failure);
}

/** Only the latest provider-owned failure counts; generated text and recovered failures do not. */
export function isAnthropicCreditExhaustion(stdout: string): boolean {
  return isCreditExhaustionError(latestProviderFailure(stdout)?.error);
}

/** True when the latest provider failure is an HTTP 402 or prepaid-credit exhaustion, so resumed runs retry it. */
export function isBillingReplayInvalid(stdout: string): boolean {
  const failure = latestProviderFailure(stdout);
  if (!failure) return false;
  return failure.status === 402 || isCreditExhaustionError(failure.error);
}
