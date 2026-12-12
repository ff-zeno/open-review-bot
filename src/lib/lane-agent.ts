const THINKING_LEVELS: Record<string, true> = { off: true, minimal: true, low: true, medium: true, high: true, xhigh: true, max: true };

/**
 * OMP agent name a manifest lane passes as `task_agent`:
 * `lane-trusted--<provider>--<model>--<thinking>`, as required by schemas/manifest.schema.json.
 */
export function laneTaskAgent(model: string, thinking: string | null | undefined): string {
  const slash = model.indexOf("/");
  const provider = (slash < 0 ? model : model.slice(0, slash)).replace(/[^a-z0-9]+/g, "-") || "unknown";
  const rest = (slash < 0 ? model : model.slice(slash + 1)).replace(/[^a-z0-9]+/g, "-") || "model";
  const think = thinking && THINKING_LEVELS[thinking] ? thinking : "off";
  return `lane-trusted--${provider}--${rest}--${think}`;
}
