import type { AgentRunnerKind } from "../lib/types.ts";

export type { AgentRunnerKind };

export type AgentUsage = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  cost?: { total?: number };
};

export interface AgentRun {
  ok: boolean;
  error?: string;
  text: string;
  /** Assistant turns completed during the session. */
  turns: number;
  /** Summed token usage and cost across turns. */
  usage: Required<Pick<AgentUsage, "input" | "output" | "cacheRead" | "cacheWrite">> & { cost: number };
  provider_model?: string;
  runner?: AgentRunnerKind;
  ms: number;
  stdout: string;
  stderr: string;
  /** Killed at the wall-clock limit. */
  timedOut: boolean;
  code: number;
}

export interface AgentCall {
  model: string;
  thinking?: string | null;
  /** Explicit harness override; defaults to `cfg.runner.default` (claude-code). */
  runner?: AgentRunnerKind;
  /** Files attached to the prompt (e.g. prompt markdown + stage input JSON). */
  files: string[];
  instruction: string;
  /** Working directory of the session: the review's head tree, read with read-only tools. */
  cwd: string;
  maxTimeSec?: number;
  signal?: AbortSignal;
  /** Test seam: binary override for CLI runners. */
  bin?: string;
  /** Test seam: custom fetch for direct-api runner. */
  fetchFn?: typeof fetch;
  /** Test seam: custom env for direct-api runner. */
  env?: Record<string, string | undefined>;
}

/** Strip `provider/` prefix when passing a model id to a single-vendor CLI harness. */
export function stripProviderPrefix(model: string): string {
  const idx = model.indexOf("/");
  return idx >= 0 ? model.slice(idx + 1) : model;
}
