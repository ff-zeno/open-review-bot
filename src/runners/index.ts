/**
 * Pluggable agent runner dispatcher for verify, merge, and final-review stages.
 * Supports: claude-code (default), omp, codex, antigravity, and direct-api (Grok/xAI, Anthropic, OpenAI, OpenRouter, etc.).
 */
import { loadGlobalConfig } from "../lib/config.ts";
import type { GlobalConfig } from "../lib/types.ts";
import { runAntigravity } from "./antigravity.ts";
import { runClaudeCode } from "./claude-code.ts";
import { runCodex } from "./codex.ts";
import { runDirectApi } from "./direct-api.ts";
import { runOmpRunner } from "./omp.ts";
import type { AgentCall, AgentRun, AgentRunnerKind } from "./types.ts";

export * from "./types.ts";
export { claudeArgs, parseClaudeStreamJson, runClaudeCode } from "./claude-code.ts";
export { AGENT_TOOLS, agentArgs, parseOmpJsonl, runOmpRunner } from "./omp.ts";
export { codexArgs, parseCodexJsonl, runCodex } from "./codex.ts";
export { antigravityArgs, parseAntigravityJsonl, runAntigravity } from "./antigravity.ts";
export { runDirectApi, runReadOnlyTool } from "./direct-api.ts";

export async function runAgent(call: AgentCall): Promise<AgentRun> {
  let runner: AgentRunnerKind | undefined = call.runner;
  if (!runner && call.bin && /(?:^|\/)omp(?:\.exe)?$/.test(call.bin)) {
    runner = "omp";
  }
  let cfg: GlobalConfig | undefined;
  try {
    cfg = await loadGlobalConfig();
  } catch {
    // Allow unit tests or standalone stage runs without a global config file.
  }
  runner ??= cfg?.runner?.default ?? "claude-code";
  switch (runner) {
    case "claude-code":
      return runClaudeCode(call, cfg?.runner?.claude_code?.binary ?? "claude", cfg?.runner?.claude_code?.use_api_key ?? false);
    case "omp":
      return runOmpRunner(call, {
        bin: cfg?.runner?.omp?.binary ?? cfg?.omp?.binary ?? "omp",
        profile: cfg?.runner?.omp?.profile ?? cfg?.omp?.v2_profile ?? "open-review-bot",
      });
    case "codex":
      return runCodex(call, cfg?.runner?.codex?.binary ?? "codex");
    case "antigravity":
      return runAntigravity(call, cfg?.runner?.antigravity?.binary ?? "agy");
    case "direct-api":
      return runDirectApi(call, cfg?.runner?.direct_api?.max_turns ?? 12);
    default:
      throw new Error(`unknown agent runner: ${String(runner)}`);
  }
}

/** Pull the first JSON object out of model text (bare, or inside a ```json fence). */
export function extractJsonObject(text: string): unknown {
  const fence = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(text);
  const body = fence?.[1] ?? text;
  const start = body.indexOf("{");
  if (start < 0) throw new Error(`no JSON object in agent output: ${text.slice(0, 200)}`);
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < body.length; i++) {
    const ch = body[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === "\"") inStr = false;
      continue;
    }
    if (ch === "\"") inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return JSON.parse(body.slice(start, i + 1));
  }
  throw new Error(`unterminated JSON object in agent output: ${text.slice(0, 200)}`);
}
