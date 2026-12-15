import { expect, test } from "bun:test";
import { isAnthropicCreditExhaustion, isBillingReplayInvalid, terminalProviderError } from "./anthropic-billing.ts";
import { extractJsonl } from "../finders/run.ts";

const credit = JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "anthropic-credits", model: "claude-opus-5-5", stopReason: "error", errorMessage: '400 {"error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}', usage: { input: 11, output: 2, cost: { total: 0.25 } } } });
function success(provider = "anthropic", text = "retained result"): string {
  return [JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_end", content: text } }), JSON.stringify({ type: "message_end", message: { role: "assistant", provider, model: "claude-opus-5-5", stopReason: "stop", usage: { input: 13, output: 3, cost: { total: 0.5 } } } })].join("\n");
}

// case: ACR-004
test("only structured provider exhaustion counts, including streaming errors", () => {
  for (const message of ["401 authentication_error: invalid API key", "429 rate_limit_error", "503 service unavailable", "Failed to fetch usage credits from billing service", "billing_error: model requires a subscription"]) {
    expect(isAnthropicCreditExhaustion(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: message } }))).toBe(false);
  }
  expect(isAnthropicCreditExhaustion(credit)).toBe(true);
  expect(isAnthropicCreditExhaustion(success("anthropic-credits", "Your credit balance is too low"))).toBe(false);
  expect(isAnthropicCreditExhaustion(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "error", error: { stopReason: "error", errorMessage: "This request would exceed your available credits given your current in-flight requests" } } }))).toBe(true);
  expect(isAnthropicCreditExhaustion(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "error", error: { error: { type: "insufficient_credits" } } } }))).toBe(true);
});

// case: ACR-004
test("successful native recovery supersedes earlier transient and credit failures", () => {
  const transient = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "429 rate_limit_error" } });
  for (const earlier of [transient, credit]) {
    const recovered = `${earlier}\n${success("anthropic-credits", "successful native recovery")}`;
    expect(terminalProviderError(recovered)).toBeUndefined();
    expect(isAnthropicCreditExhaustion(recovered)).toBe(false);
    expect(extractJsonl(recovered)).toMatchObject({ text: "successful native recovery", errorMessage: undefined });
  }
});

// case: ACR-002
// case: ACR-004
test("latest streaming failure remains authoritative after partial text or an earlier successful turn", () => {
  const streamCredit = JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "error", error: { stopReason: "error", errorMessage: "Your credit balance is too low" } } });
  const partial = JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_end", content: "{\"findings\":[]}" } });
  for (const prefix of [partial, success("anthropic-credits")]) {
    const stdout = `${prefix}\n${streamCredit}`;
    expect(isAnthropicCreditExhaustion(stdout)).toBe(true);
    expect(terminalProviderError(stdout)).toBe("Your credit balance is too low");
  }
  const finalTransient = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "503 service unavailable" } });
  expect(isAnthropicCreditExhaustion(`${credit}\n${finalTransient}`)).toBe(false);
  expect(terminalProviderError(`${credit}\n${finalTransient}`)).toBe("503 service unavailable");
  expect(isAnthropicCreditExhaustion(`${success()}\n${credit}`)).toBe(true);
});

test("HTTP 402 billing failures invalidate replay even when wording is non-Anthropic", () => {
  const refuseless402 = JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      provider: "refuseless-flux",
      model: "deepseek-v4.1-flash-fast",
      stopReason: "error",
      errorStatus: 402,
      errorMessage: "402 Balance too low for this request. Top up to continue.",
    },
  });
  expect(isBillingReplayInvalid(refuseless402)).toBe(true);
  expect(isBillingReplayInvalid(credit)).toBe(true);
  expect(isBillingReplayInvalid(success("refuseless-flux"))).toBe(false);
});
