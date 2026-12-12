/**
 * OMP CLI runner (`omp --profile <profile> -p --no-session --mode json`).
 * Supports Anthropic, OpenAI Codex, xAI Grok, and custom OMP providers with read-only code tools.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { terminalProviderError } from "../lib/anthropic-billing.ts";
import { ROOT } from "../lib/config.ts";
import { spawnOmp } from "../lib/omp-limit.ts";
import type { AgentCall, AgentRun, AgentUsage } from "./types.ts";

/** The only tools an OMP agent session may use. No bash, edit or write. */
export const AGENT_TOOLS = ["read", "grep", "find", "ast_grep", "lsp"] as const;
const OUTPUT_CAP_EXTENSION = join(ROOT, "src/lib/omp-output-cap.ts");

export function agentArgs(bin: string, profile: string, call: Omit<AgentCall, "cwd" | "signal" | "bin" | "fetchFn" | "env">): string[] {
  const max = String(call.maxTimeSec ?? 1200);
  const args = [bin, "--profile", profile];
  if (existsSync(OUTPUT_CAP_EXTENSION)) {
    args.push("--extension", OUTPUT_CAP_EXTENSION);
  }
  args.push("-p", "--no-session", "--mode", "json", "--max-time", max, "--model", call.model);
  if (call.thinking) args.push("--thinking", call.thinking);
  args.push(`--tools=${AGENT_TOOLS.join(",")}`, "--approval-mode=yolo");
  for (const f of call.files) args.push(`@${f}`);
  args.push(call.instruction);
  return args;
}

export function parseOmpJsonl(stdout: string): Pick<AgentRun, "text" | "turns" | "usage" | "provider_model"> {
  let text = "";
  let turns = 0;
  let provider_model: string | undefined;
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let ev: {
      type?: unknown;
      assistantMessageEvent?: { type?: unknown; content?: unknown };
      message?: { role?: unknown; usage?: AgentUsage; provider?: unknown; model?: unknown };
    };
    try {
      ev = JSON.parse(t);
    } catch {
      continue;
    }
    if (ev?.type === "message_update" && ev.assistantMessageEvent?.type === "text_end") {
      if (typeof ev.assistantMessageEvent.content === "string") text = ev.assistantMessageEvent.content;
    }
    if (ev?.type === "message_end" && ev.message?.role === "assistant") {
      turns++;
      const u = ev.message.usage;
      if (u) {
        usage.input += u.input ?? 0;
        usage.output += u.output ?? 0;
        usage.cacheRead += u.cacheRead ?? 0;
        usage.cacheWrite += u.cacheWrite ?? 0;
        usage.cost += u.cost?.total ?? 0;
      }
      if (typeof ev.message.provider === "string" && typeof ev.message.model === "string") {
        provider_model = `${ev.message.provider}/${ev.message.model}`;
      }
    }
  }
  return { text, turns, usage, provider_model };
}

export async function runOmpRunner(call: AgentCall, opts: { bin?: string; profile?: string } = {}): Promise<AgentRun> {
  const bin = call.bin ?? opts.bin ?? "omp";
  const profile = opts.profile ?? "open-review-bot";
  const args = agentArgs(bin, profile, call);
  const t0 = performance.now();
  const { stdout, stderr, code, timedOut } = await spawnOmp(args, {
    cwd: call.cwd,
    env: call.env,
    timeoutSec: call.maxTimeSec ?? 1200,
    signal: call.signal,
  });
  call.signal?.throwIfAborted();
  const ms = Math.round(performance.now() - t0);
  const parsed = parseOmpJsonl(stdout);
  const providerError = terminalProviderError(stdout);
  const ok = !timedOut && code === 0 && parsed.text.length > 0 && !providerError;
  const error = ok
    ? undefined
    : timedOut
      ? `timeout after ${call.maxTimeSec ?? 1200}s on ${call.model}`
      : providerError ?? (code === 0 && parsed.text.length === 0
        ? "omp exited 0 with empty or unparseable output"
        : `omp exit ${code}: ${stderr.slice(0, 500)}`);
  return { ok, error, ...parsed, runner: "omp", ms, stdout, stderr, timedOut, code };
}
