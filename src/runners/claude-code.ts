/**
 * Claude Code CLI runner (`claude -p --output-format stream-json`).
 * Works with a Claude Pro/Max subscription (`claude login`) or `ANTHROPIC_API_KEY`.
 */
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { LlmRequest, LlmResult } from "../llm/client.ts";
import { llmModel, priceUsage } from "../llm/models.ts";
import { terminalProviderError } from "../lib/anthropic-billing.ts";
import { spawnOmp } from "../lib/omp-limit.ts";
import { stripProviderPrefix, type AgentCall, type AgentRun } from "./types.ts";

export const CLAUDE_TOOLS = ["Read", "Grep", "Glob"] as const;

function buildPrompt(call: Pick<AgentCall, "files" | "instruction">): string {
  if (call.files.length === 0) return call.instruction;
  const list = call.files.map(f => `- ${f}`).join("\n");
  return `First read the following instruction and input files in full using the Read tool:\n${list}\n\nThen follow these instructions:\n${call.instruction}`;
}

function extraAddDirs(cwd: string, files: string[]): string[] {
  const dirs = new Set<string>();
  for (const f of files) {
    const d = dirname(f);
    const rel = relative(cwd, d);
    if (rel.startsWith("..") || rel.startsWith("/")) dirs.add(d);
  }
  return [...dirs];
}

function baseArgs(bin: string, call: Pick<AgentCall, "model" | "thinking">, tools: readonly string[]): string[] {
  const model = stripProviderPrefix(call.model);
  const args = [
    bin,
    "-p",
    "--no-session-persistence",
    "--output-format", "stream-json",
    "--verbose",
    "--safe-mode",
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--mcp-config", '{"mcpServers":{}}',
    "--tools", tools.join(","),
    ...(tools.length ? ["--allowedTools", tools.join(",")] : []),
    "--permission-mode", "dontAsk",
    "--model", model,
  ];
  if (call.thinking && call.thinking !== "off") {
    args.push("--effort", call.thinking);
  }
  return args;
}

export function claudeArgs(bin: string, call: Omit<AgentCall, "signal" | "bin" | "fetchFn" | "env">): string[] {
  const args = baseArgs(bin, call, CLAUDE_TOOLS);
  for (const dir of extraAddDirs(call.cwd, call.files)) {
    args.push("--add-dir", dir);
  }
  // `--add-dir` takes several values; without `--` the prompt is read as one more directory and claude exits 1.
  args.push("--", buildPrompt(call));
  return args;
}

function readClaudeStream(stdout: string) {
  let provider = "unknown";
  let completed = false;
  const models = new Set<string>();
  let text = "";
  let turns = 0;
  let provider_model: string | undefined;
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
    if (ev.type === "system" && ev.subtype === "init") {
      if (ev.apiKeySource === "none") provider = "claude-code";
      if (ev.apiKeySource === "ANTHROPIC_API_KEY") provider = "anthropic";
      if (typeof ev.model === "string") models.add(ev.model);
    } else if (ev.type === "assistant") {
      turns++;
      const msg = ev.message as {
        model?: unknown;
        content?: Array<{ type?: unknown; text?: unknown }>;
      } | undefined;
      if (typeof msg?.model === "string") {
        models.add(msg.model);
        provider_model = `anthropic/${msg.model}`;
      }
      if (Array.isArray(msg?.content)) {
        const chunk = msg.content
          .filter(c => c?.type === "text" && typeof c.text === "string")
          .map(c => c.text as string)
          .join("");
        if (chunk) text = chunk;
      }
    } else if (ev.type === "result") {
      completed = ev.is_error !== true && (ev.subtype == null || ev.subtype === "success");
      if (ev.modelUsage && typeof ev.modelUsage === "object") {
        for (const id of Object.keys(ev.modelUsage)) models.add(id);
      }
      if (typeof ev.result === "string" && ev.result.length > 0) text = ev.result;
      if (typeof ev.num_turns === "number" && ev.num_turns > turns) turns = ev.num_turns;
      if (typeof ev.total_cost_usd === "number" && Number.isFinite(ev.total_cost_usd)) {
        usage.cost = ev.total_cost_usd;
      }
      const u = ev.usage as {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      } | undefined;
      if (u) {
        usage.input = u.input_tokens ?? 0;
        usage.output = u.output_tokens ?? 0;
        usage.cacheRead = u.cache_read_input_tokens ?? 0;
        usage.cacheWrite = u.cache_creation_input_tokens ?? 0;
      }
    }
  }
  return { text, turns, usage, provider_model, provider, completed, models };
}

export function parseClaudeStreamJson(stdout: string): Pick<AgentRun, "text" | "turns" | "usage" | "provider_model"> {
  const { text, turns, usage, provider_model } = readClaudeStream(stdout);
  return { text, turns, usage, provider_model };
}

/** A finder receives only its packet, never the agent stages' access to the checkout. */
export async function callClaudeFinder(req: LlmRequest, binary: string): Promise<LlmResult> {
  const startedAt = Date.now();
  const spec = llmModel(req.model);
  const cwd = await mkdtemp(join(tmpdir(), "orb-packet-"));
  try {
    // Packets can exceed the OS argument limit. Keep them out of the process listing too.
    const proc = await spawnOmp(baseArgs(binary, req, []), {
      cwd, signal: req.signal, timeoutSec: req.timeoutMs / 1000,
      env: { ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined, REFUSELESS_API_KEY: undefined },
      stdin: [req.prompt.system, req.prompt.packet, req.prompt.suffix].join("\n\n"),
    }).catch(() => null);
    const parsed = readClaudeStream(proc?.stdout ?? "");
    const { cost, ...tokens } = parsed.usage;
    const usage = priceUsage(spec, tokens);
    if (cost > 0) usage.cost.total = cost;
    const sameModel = parsed.models.size === 1 && parsed.models.has(spec.apiModel);
    const errorMessage = !proc ? "Could not start Claude Code for the finder"
      : parsed.provider !== "claude-code" ? "Claude Code did not confirm a subscription login"
      : !sameModel ? `Claude Code did not confirm ${spec.apiModel}`
      : proc.code !== 0 || !parsed.completed || !parsed.text.trim() ? "Claude Code did not complete the finder"
      : undefined;
    const aborted = req.signal?.aborted || proc?.timedOut;
    return {
      provider: parsed.provider, model: parsed.provider_model?.slice("anthropic/".length) ?? spec.apiModel,
      text: errorMessage || aborted ? "" : parsed.text,
      stopReason: aborted ? "aborted" : errorMessage ? "error" : "stop", errorMessage,
      timedOut: proc?.timedOut ?? false, stalled: false, usage, startedAt, completedAt: Date.now(),
    };
  } finally {
    await rmdir(cwd).catch(() => {});
  }
}

export async function runClaudeCode(call: AgentCall, bin = "claude", useApiKey = false): Promise<AgentRun> {
  const args = claudeArgs(call.bin ?? bin, call);
  const t0 = performance.now();
  const { stdout, stderr, code, timedOut } = await spawnOmp(args, {
    cwd: call.cwd,
    env: useApiKey ? call.env : { ...call.env, ANTHROPIC_API_KEY: undefined },
    timeoutSec: call.maxTimeSec ?? 1200,
    signal: call.signal,
  });
  call.signal?.throwIfAborted();
  const ms = Math.round(performance.now() - t0);
  const parsed = parseClaudeStreamJson(stdout);
  const providerError = terminalProviderError(stdout);
  const ok = !timedOut && code === 0 && parsed.text.length > 0 && !providerError;
  const error = ok
    ? undefined
    : timedOut
      ? `timeout after ${call.maxTimeSec ?? 1200}s on ${call.model}`
      : providerError ?? (code === 0 && parsed.text.length === 0
        ? "claude-code exited 0 with empty or unparseable output"
        : `claude exit ${code}: ${stderr.slice(0, 500)}`);
  return { ok, error, ...parsed, runner: "claude-code", ms, stdout, stderr, timedOut, code };
}
