/**
 * Antigravity CLI runner (`agy --print --output-format stream-json --mode plan --sandbox`).
 */
import { dirname, relative } from "node:path";
import { spawnOmp } from "../lib/omp-limit.ts";
import { stripProviderPrefix, type AgentCall, type AgentRun } from "./types.ts";

function buildPrompt(call: Pick<AgentCall, "files" | "instruction">): string {
  if (call.files.length === 0) return call.instruction;
  const list = call.files.map(f => `- ${f}`).join("\n");
  return `First read these instruction and input files in full:\n${list}\n\nThen follow these instructions:\n${call.instruction}`;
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

export function antigravityArgs(bin: string, call: Omit<AgentCall, "signal" | "bin" | "fetchFn" | "env">): string[] {
  const model = stripProviderPrefix(call.model);
  const args = [
    bin,
    "--print",
    "--output-format", "stream-json",
    "--mode", "plan",
    "--sandbox",
    "--disable-slash-commands",
  ];
  if (model) args.push("--model", model);
  if (call.thinking && call.thinking !== "off") {
    args.push("--effort", call.thinking);
  }
  if (call.maxTimeSec) {
    args.push("--print-timeout", `${call.maxTimeSec}s`);
  }
  for (const dir of extraAddDirs(call.cwd, call.files)) {
    args.push("--add-dir", dir);
  }
  args.push(buildPrompt(call));
  return args;
}

export function parseAntigravityJsonl(stdout: string, requestedModel?: string): Pick<AgentRun, "text" | "turns" | "usage" | "provider_model"> {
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
    if (ev.type === "assistant") {
      turns++;
      const msg = ev.message as { content?: Array<{ type?: unknown; text?: unknown }> } | undefined;
      if (Array.isArray(msg?.content)) {
        const chunk = msg.content.filter(c => c?.type === "text" && typeof c.text === "string").map(c => c.text as string).join("");
        if (chunk) text = chunk;
      }
    } else if (ev.type === "result") {
      if (typeof ev.result === "string" && ev.result.length > 0) text = ev.result;
      const u = ev.usage as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number } | undefined;
      if (u) {
        usage.input = u.input_tokens ?? 0;
        usage.output = u.output_tokens ?? 0;
        usage.cacheRead = u.cache_read_input_tokens ?? 0;
      }
    } else if (typeof ev.text === "string" && ev.text.length > 0) {
      text = ev.text;
      turns = Math.max(turns, 1);
    }
  }
  return { text, turns, usage, provider_model };
}

export async function runAntigravity(call: AgentCall, bin = "agy"): Promise<AgentRun> {
  const args = antigravityArgs(call.bin ?? bin, call);
  const t0 = performance.now();
  const { stdout, stderr, code, timedOut } = await spawnOmp(args, {
    cwd: call.cwd,
    env: call.env,
    timeoutSec: call.maxTimeSec ?? 1200,
    signal: call.signal,
  });
  call.signal?.throwIfAborted();
  const ms = Math.round(performance.now() - t0);
  const parsed = parseAntigravityJsonl(stdout, call.model);
  const ok = !timedOut && code === 0 && parsed.text.length > 0;
  const error = ok
    ? undefined
    : timedOut
      ? `timeout after ${call.maxTimeSec ?? 1200}s on ${call.model}`
      : code === 0 && parsed.text.length === 0
        ? "antigravity exited 0 with empty or unparseable output"
        : `agy exit ${code}: ${stderr.slice(0, 500)}`;
  return { ok, error, ...parsed, runner: "antigravity", ms, stdout, stderr, timedOut, code };
}
