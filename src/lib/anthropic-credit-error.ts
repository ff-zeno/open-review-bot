/** Match only explicit prepaid-credit exhaustion in provider-owned error fields. */
export function isCreditExhaustionError(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return /\bcredit balance is too low\b|\binsufficient credits?\b|\binsufficient balance\b|\bcredits? (?:balance )?(?:exhausted|depleted)\b|\b(?:exceed\w*|not enough)\b[^\n]{0,60}\b(?:available )?credits?\b/i.test(value);
  if (!value || typeof value !== "object" || depth > 4) return false;
  const error = value as Record<string, unknown>;
  return error.type === "insufficient_credits" || error.code === "insufficient_credits"
    || isCreditExhaustionError(error.message, depth + 1)
    || isCreditExhaustionError(error.errorMessage, depth + 1)
    || isCreditExhaustionError(error.error, depth + 1);
}
