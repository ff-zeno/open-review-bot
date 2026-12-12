/**
 * Direct-API read-only agent loop.
 * Enables Grok (xAI), Anthropic API, OpenAI API, OpenRouter, Refuseless, or any custom provider
 * in `config/models.yml` to run verify, merge, and final-review stages without an external CLI harness.
 * Exposes three path-jailed read-only tools confined to `call.cwd`: read_file, grep_files, glob_files.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { llmModel, priceUsage, resolveApiKey, type LlmModel } from "../llm/models.ts";
import type { AgentCall, AgentRun } from "./types.ts";

const MAX_TOOL_OUTPUT = 24_000;
const MAX_GREP_PATTERN_LENGTH = 500;
const MAX_GREP_LINE_LENGTH = 4_000;
const MAX_GREP_DURATION_MS = 2_000;

function matchQuantifierAt(pattern: string, pos: number): number {
  const ch = pattern[pos];
  if (ch === "*" || ch === "+") {
    return pattern[pos + 1] === "?" ? 2 : 1;
  }
  if (ch === "{") {
    const m = /^\{\d+(?:,\d*)?\}\??/.exec(pattern.slice(pos));
    if (m) return m[0].length;
  }
  return 0;
}

function hasNestedQuantifiers(pattern: string): boolean {
  const stack: boolean[] = [];
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      stack.push(false);
      continue;
    }
    if (ch === ")") {
      const innerHasQuantifier = stack.pop() ?? false;
      let next = i + 1;
      while (next < pattern.length && /\s/.test(pattern[next]!)) next++;
      const outerQuantLen = matchQuantifierAt(pattern, next);
      if (innerHasQuantifier && outerQuantLen > 0) return true;
      if (stack.length > 0 && (innerHasQuantifier || outerQuantLen > 0)) {
        stack[stack.length - 1] = true;
      }
      continue;
    }
    const qLen = matchQuantifierAt(pattern, i);
    if (qLen > 0) {
      if (stack.length > 0) stack[stack.length - 1] = true;
      i += qLen - 1;
    }
  }
  return false;
}

function isWithinRealRoot(realRoot: string, realCandidate: string): boolean {
  const rel = relative(realRoot, realCandidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function jailPath(cwd: string, relPath: string): string {
  const realCwd = realpathSync(cwd);
  const abs = resolve(realCwd, relPath);
  if (!isWithinRealRoot(realCwd, abs)) {
    throw new Error(`path outside workspace: ${relPath}`);
  }
  if (existsSync(abs)) {
    const realTarget = realpathSync(abs);
    if (!isWithinRealRoot(realCwd, realTarget)) {
      throw new Error(`path outside workspace: ${relPath}`);
    }
    return realTarget;
  }
  let ancestor = dirname(abs);
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const realAncestor = realpathSync(ancestor);
  if (!isWithinRealRoot(realCwd, realAncestor)) {
    throw new Error(`path outside workspace: ${relPath}`);
  }
  return abs;
}

export async function runReadOnlyTool(
  cwd: string,
  name: string,
  args: Record<string, unknown>,
  opts?: { grepTimeoutMs?: number },
): Promise<string> {
  try {
    if (name === "read_file") {
      const path = String(args.path ?? "");
      if (!path) return "error: path is required";
      const abs = jailPath(cwd, path);
      const st = statSync(abs);
      if (st.isDirectory()) return "error: path is a directory";
      const lines = readFileSync(abs, "utf8").split("\n");
      const start = Math.max(1, Number(args.start_line ?? 1) || 1);
      const end = Math.min(lines.length, Number(args.end_line ?? start + 199) || start + 199);
      const slice = lines.slice(start - 1, end).map((l, i) => `${start + i}:${l}`).join("\n");
      return slice.slice(0, MAX_TOOL_OUTPUT);
    }
    if (name === "glob_files") {
      const pattern = String(args.pattern ?? "**/*");
      if (isAbsolute(pattern) || pattern.startsWith("/") || pattern.split(/[\\/]/).includes("..")) {
        throw new Error(`path outside workspace: ${pattern}`);
      }
      const realCwd = realpathSync(cwd);
      const glob = new Bun.Glob(pattern);
      const matches: string[] = [];
      for await (const m of glob.scan({ cwd: realCwd, onlyFiles: true })) {
        if (m.startsWith(".git/")) continue;
        try {
          const realMatch = realpathSync(resolve(realCwd, m));
          if (!isWithinRealRoot(realCwd, realMatch)) continue;
        } catch {
          continue;
        }
        matches.push(m);
        if (matches.length >= 200) break;
      }
      return matches.join("\n") || "(no matches)";
    }
    if (name === "grep_files") {
      const pattern = String(args.pattern ?? "");
      if (!pattern) return "error: pattern is required";
      if (pattern.length > MAX_GREP_PATTERN_LENGTH) {
        return `error: pattern exceeds maximum length of ${MAX_GREP_PATTERN_LENGTH} characters`;
      }
      if (hasNestedQuantifiers(pattern)) {
        return "error: pattern rejected because nested quantifiers can cause catastrophic backtracking";
      }
      const re = new RegExp(pattern, "i");
      const realCwd = realpathSync(cwd);
      const sub = args.path ? jailPath(realCwd, String(args.path)) : realCwd;
      const maxResults = Math.min(100, Math.max(1, Number(args.max_results ?? 50) || 50));
      const timeoutMs = opts?.grepTimeoutMs ?? MAX_GREP_DURATION_MS;
      const deadline = performance.now() + timeoutMs;
      const glob = new Bun.Glob("**/*");
      const hits: string[] = [];
      for await (const rel of glob.scan({ cwd: sub, onlyFiles: true })) {
        if (performance.now() >= deadline) {
          return hits.length > 0
            ? `${hits.join("\n").slice(0, MAX_TOOL_OUTPUT - 40)}\n...(grep_files timed out)`
            : `error: grep_files timed out after ${timeoutMs}ms`;
        }
        if (rel.startsWith(".git/") || rel.includes("node_modules/")) continue;
        const abs = resolve(sub, rel);
        try {
          const realFile = realpathSync(abs);
          if (!isWithinRealRoot(realCwd, realFile)) continue;
          if (statSync(realFile).size > 512_000) continue;
          const text = readFileSync(realFile, "utf8");
          if (text.includes("\0")) continue;
          const lines = text.split("\n");
          for (let i = 0; i < lines.length; i++) {
            if (performance.now() >= deadline) {
              return hits.length > 0
                ? `${hits.join("\n").slice(0, MAX_TOOL_OUTPUT - 40)}\n...(grep_files timed out)`
                : `error: grep_files timed out after ${timeoutMs}ms`;
            }
            const rawLine = lines[i]!;
            const line = rawLine.length > MAX_GREP_LINE_LENGTH ? rawLine.slice(0, MAX_GREP_LINE_LENGTH) : rawLine;
            if (re.test(line)) {
              hits.push(`${relative(realCwd, realFile)}:${i + 1}:${rawLine.slice(0, 200)}`);
              if (hits.length >= maxResults) return hits.join("\n").slice(0, MAX_TOOL_OUTPUT);
            }
          }
        } catch { /* skip unreadable */ }
      }
      return hits.join("\n").slice(0, MAX_TOOL_OUTPUT) || "(no matches)";
    }
    return `error: unknown tool ${name}`;
  } catch (e) {
    return `error: ${(e as Error).message}`;
  }
}

const TOOL_SPECS = [
  {
    name: "read_file",
    description: "Read lines from a file inside the reviewed repository checkout.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repo-relative file path" },
        start_line: { type: "integer", description: "1-based start line (default 1)" },
        end_line: { type: "integer", description: "1-based inclusive end line (default start_line + 199)" },
      },
      required: ["path"],
    },
  },
  {
    name: "grep_files",
    description: "Case-insensitive regex search across files in the reviewed repository checkout.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "JavaScript regular expression" },
        path: { type: "string", description: "Optional repo-relative subdirectory" },
        max_results: { type: "integer", description: "Maximum matching lines (default 50, max 100)" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "glob_files",
    description: "List repo-relative file paths matching a glob pattern.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern, e.g. src/**/*.ts" },
      },
      required: ["pattern"],
    },
  },
] as const;

function buildInitialUserMessage(call: Pick<AgentCall, "files" | "instruction">): string {
  const parts: string[] = [];
  for (const f of call.files) {
    parts.push(`<file path="${f}">\n${readFileSync(f, "utf8")}\n</file>`);
  }
  parts.push(call.instruction);
  return parts.join("\n\n");
}

async function runOpenAiLoop(
  model: LlmModel,
  key: string,
  call: AgentCall,
  maxTurns: number,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<{ text: string; turns: number; tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }; log: unknown[]; exhausted: boolean }> {
  const messages: Record<string, unknown>[] = [
    { role: "system", content: "You are a code review verification and orchestration agent. Use the provided read-only tools only when you need to inspect code in the checkout. Return the exact JSON requested." },
    { role: "user", content: buildInitialUserMessage(call) },
  ];
  const tools = TOOL_SPECS.map(t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const log: unknown[] = [];
  let text = "";
  let turns = 0;
  let finished = false;

  for (let turn = 0; turn < maxTurns; turn++) {
    turns++;
    const body: Record<string, unknown> = {
      ...(model.extraBody ?? {}),
      model: model.apiModel,
      messages,
      tools,
      max_completion_tokens: Math.min(model.requestMaxTokens, 32_768),
      ...(call.thinking && call.thinking !== "off" && model.efforts.includes(call.thinking) ? { reasoning_effort: call.thinking } : {}),
    };
    const res = await fetchFn(`${model.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    const raw = await res.text();
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const errJson = JSON.parse(raw) as { error?: { message?: string } };
        if (errJson?.error?.message) msg = `${msg}: ${errJson.error.message}`;
        else if (raw.trim()) msg = `${msg}: ${raw.trim().slice(0, 300)}`;
      } catch {
        if (raw.trim()) msg = `${msg}: ${raw.trim().slice(0, 300)}`;
      }
      throw new Error(msg);
    }
    let data: {
      error?: { message?: string };
      choices?: Array<{ message?: { role?: string; content?: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    };
    try {
      data = JSON.parse(raw) as typeof data;
    } catch {
      throw new Error(`HTTP ${res.status}: invalid JSON response: ${raw.trim().slice(0, 300)}`);
    }
    if (data.error) throw new Error(data.error.message ?? `HTTP ${res.status}`);
    log.push(data);
    const cached = data.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    tokens.input += Math.max(0, (data.usage?.prompt_tokens ?? 0) - cached);
    tokens.cacheRead += cached;
    tokens.output += data.usage?.completion_tokens ?? 0;

    const msg = data.choices?.[0]?.message;
    if (!msg) { finished = true; break; }
    if (typeof msg.content === "string" && msg.content.length > 0) text = msg.content;
    const calls = msg.tool_calls ?? [];
    if (calls.length === 0) { finished = true; break; }

    messages.push({ role: "assistant", content: msg.content ?? "", tool_calls: calls });
    for (const tc of calls) {
      let parsedArgs: Record<string, unknown> = {};
      try { parsedArgs = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>; } catch { /* ignore */ }
      const out = await runReadOnlyTool(call.cwd, tc.function.name, parsedArgs);
      messages.push({ role: "tool", tool_call_id: tc.id, content: out });
    }
  }
  return { text, turns, tokens, log, exhausted: !finished };
}

async function runAnthropicLoop(
  model: LlmModel,
  key: string,
  call: AgentCall,
  maxTurns: number,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<{ text: string; turns: number; tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }; log: unknown[]; exhausted: boolean }> {
  const messages: Record<string, unknown>[] = [{ role: "user", content: buildInitialUserMessage(call) }];
  const tools = TOOL_SPECS.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const log: unknown[] = [];
  let text = "";
  let turns = 0;
  let finished = false;

  for (let turn = 0; turn < maxTurns; turn++) {
    turns++;
    const effort = call.thinking && call.thinking !== "off" && model.efforts.includes(call.thinking) ? call.thinking : null;
    const body: Record<string, unknown> = {
      model: model.apiModel,
      max_tokens: Math.min(model.requestMaxTokens, 32_768),
      system: "You are a code review verification and orchestration agent. Use the provided read-only tools only when you need to inspect code in the checkout. Return the exact JSON requested.",
      tools,
      messages,
      ...(effort ? { thinking: { type: "adaptive", display: "omitted" }, output_config: { effort } } : {}),
    };
    const res = await fetchFn(`${model.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    const raw = await res.text();
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const errJson = JSON.parse(raw) as { error?: { message?: string } };
        if (errJson?.error?.message) msg = `${msg}: ${errJson.error.message}`;
        else if (raw.trim()) msg = `${msg}: ${raw.trim().slice(0, 300)}`;
      } catch {
        if (raw.trim()) msg = `${msg}: ${raw.trim().slice(0, 300)}`;
      }
      throw new Error(msg);
    }
    let data: {
      error?: { message?: string };
      content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
      usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
    };
    try {
      data = JSON.parse(raw) as typeof data;
    } catch {
      throw new Error(`HTTP ${res.status}: invalid JSON response: ${raw.trim().slice(0, 300)}`);
    }
    if (data.error) throw new Error(data.error.message ?? `HTTP ${res.status}`);
    log.push(data);
    tokens.input += data.usage?.input_tokens ?? 0;
    tokens.output += data.usage?.output_tokens ?? 0;
    tokens.cacheRead += data.usage?.cache_read_input_tokens ?? 0;
    tokens.cacheWrite += data.usage?.cache_creation_input_tokens ?? 0;

    const blocks = data.content ?? [];
    const textParts = blocks.filter(b => b.type === "text" && typeof b.text === "string").map(b => b.text as string);
    if (textParts.length > 0) text = textParts.join("\n");
    const toolUses = blocks.filter(b => b.type === "tool_use" && b.id && b.name);
    if (toolUses.length === 0) { finished = true; break; }

    messages.push({ role: "assistant", content: blocks });
    const results = [];
    for (const tu of toolUses) {
      const out = await runReadOnlyTool(call.cwd, tu.name!, tu.input ?? {});
      results.push({ type: "tool_result", tool_use_id: tu.id, content: out });
    }
    messages.push({ role: "user", content: results });
  }
  return { text, turns, tokens, log, exhausted: !finished };
}

export async function runDirectApi(call: AgentCall, maxTurns = 12): Promise<AgentRun> {
  const t0 = performance.now();
  let model: LlmModel;
  try {
    model = llmModel(call.model);
  } catch (e) {
    const msg = (e as Error).message;
    return {
      ok: false,
      error: msg,
      text: "",
      turns: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      provider_model: call.model,
      runner: "direct-api",
      ms: Math.round(performance.now() - t0),
      stdout: "",
      stderr: msg,
      timedOut: false,
      code: 1,
    };
  }
  const key = resolveApiKey(model, call.env ?? process.env);
  if (!key) {
    return {
      ok: false,
      error: `missing API key: environment variable ${model.keyEnv} is not set`,
      text: "",
      turns: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      provider_model: model.id,
      runner: "direct-api",
      ms: 0,
      stdout: "",
      stderr: "",
      timedOut: false,
      code: 1,
    };
  }
  const ctl = new AbortController();
  const timeoutMs = (call.maxTimeSec ?? 1200) * 1000;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
  const onAbort = () => ctl.abort();
  call.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const fetchFn = call.fetchFn ?? fetch;
    const res = model.api === "anthropic"
      ? await runAnthropicLoop(model, key, call, maxTurns, fetchFn, ctl.signal)
      : await runOpenAiLoop(model, key, call, maxTurns, fetchFn, ctl.signal);
    const priced = priceUsage(model, res.tokens);
    const ms = Math.round(performance.now() - t0);
    if (res.exhausted) {
      return {
        ok: false,
        error: "direct-api reached max_turns without a final answer",
        text: "",
        turns: res.turns,
        usage: {
          input: priced.input,
          output: priced.output,
          cacheRead: priced.cacheRead,
          cacheWrite: priced.cacheWrite,
          cost: priced.cost.total,
        },
        provider_model: model.id,
        runner: "direct-api",
        ms,
        stdout: res.log.map(e => JSON.stringify(e)).join("\n"),
        stderr: "",
        timedOut: false,
        code: 1,
      };
    }
    const ok = res.text.length > 0;
    return {
      ok,
      error: ok ? undefined : `direct-api returned empty response on ${model.id}`,
      text: res.text,
      turns: res.turns,
      usage: {
        input: priced.input,
        output: priced.output,
        cacheRead: priced.cacheRead,
        cacheWrite: priced.cacheWrite,
        cost: priced.cost.total,
      },
      provider_model: model.id,
      runner: "direct-api",
      ms,
      stdout: res.log.map(e => JSON.stringify(e)).join("\n"),
      stderr: "",
      timedOut: false,
      code: ok ? 0 : 1,
    };
  } catch (e) {
    call.signal?.throwIfAborted();
    const ms = Math.round(performance.now() - t0);
    return {
      ok: false,
      error: timedOut ? `timeout after ${call.maxTimeSec ?? 1200}s on ${model.id}` : `direct-api error: ${(e as Error).message}`,
      text: "",
      turns: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      provider_model: model.id,
      runner: "direct-api",
      ms,
      stdout: "",
      stderr: (e as Error).message,
      timedOut,
      code: 1,
    };
  } finally {
    clearTimeout(timer);
    call.signal?.removeEventListener("abort", onAbort);
  }
}
