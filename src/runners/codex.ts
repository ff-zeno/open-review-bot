/**
 * OpenAI Codex CLI runner (`codex exec --json --sandbox read-only`).
 * Works with a ChatGPT subscription (`codex login`) or `OPENAI_API_KEY`.
 */
import { readFileSync } from "node:fs";
import { spawnOmp } from "../lib/omp-limit.ts";
import { stripProviderPrefix, type AgentCall, type AgentRun } from "./types.ts";

function buildPrompt(call: Pick<AgentCall, "files" | "instruction">): string {
  const parts: string[] = [];
  for (const f of call.files) {
    try {
      const content = readFileSync(f, "utf8");
      parts.push(`<file path="${f}">\n${content}\n</file>`);
    } catch {
      parts.push(`Read file: ${f}`);
    }
  }
  parts.push(call.instruction);
  return parts.join("\n\n");
}

export function codexArgs(bin: string, call: Omit<AgentCall, "signal" | "bin" | "fetchFn" | "env">): string[] {
  const model = stripProviderPrefix(call.model);
  const args = [
    bin,
    "exec",
    "--json",
    "--ephemeral",
    "--sandbox", "read-only",
    "--skip-git-repo-check",
    "-C", call.cwd,
    "-m", model,
  ];
  if (call.thinking && call.thinking !== "off") {
    args.push("-c", `model_reasoning_effort="${call.thinking}"`);
  }
  args.push("-");
  return args;
}

export function parseCodexJsonl(stdout: string, requestedModel?: string): Pick<AgentRun, "text" | "turns" | "usage" | "provider_model"> {
  let text = "";
  let turns = 0;
  let provider_model = requestedModel;
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(t) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (ev.type === "item.completed") {
      const item = ev.item as { type?: unknown; text?: unknown } | undefined;
      if (item?.type === "agent_message" && typeof item.text === "string" && item.text.length > 0) {
        text = item.text;
        turns++;
      }
    } else if (ev.type === "turn.completed") {
      const u = ev.usage as {
        input_tokens?: number;
        cached_input_tokens?: number;
        output_tokens?: number;
      } | undefined;
      if (u) {
        const cached = u.cached_input_tokens ?? 0;
        usage.input += Math.max(0, (u.input_tokens ?? 0) - cached);
        usage.cacheRead += cached;
        usage.output += u.output_tokens ?? 0;
      }
    }
  }
  return { text, turns, usage, provider_model };
}

export async function runCodex(call: AgentCall, bin = "codex"): Promise<AgentRun> {
  const args = codexArgs(call.bin ?? bin, call);
  const prompt = buildPrompt(call);
  const t0 = performance.now();
  const { stdout, stderr, code, timedOut } = await spawnOmp(args, {
    cwd: call.cwd,
    env: call.env,
    stdin: prompt,
    timeoutSec: call.maxTimeSec ?? 1200,
    signal: call.signal,
  });
  call.signal?.throwIfAborted();
  const ms = Math.round(performance.now() - t0);
  const parsed = parseCodexJsonl(stdout, call.model);
  const ok = !timedOut && code === 0 && parsed.text.length > 0;
  const error = ok
    ? undefined
    : timedOut
      ? `timeout after ${call.maxTimeSec ?? 1200}s on ${call.model}`
      : code === 0 && parsed.text.length === 0
        ? "codex exited 0 with empty or unparseable output"
        : `codex exit ${code}: ${stderr.slice(0, 500)}`;
  return { ok, error, ...parsed, runner: "codex", ms, stdout, stderr, timedOut, code };
}
