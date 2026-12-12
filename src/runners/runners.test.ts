import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callClaudeFinder } from "./claude-code.ts";
import {
  agentArgs,
  antigravityArgs,
  claudeArgs,
  codexArgs,
  extractJsonObject,
  parseAntigravityJsonl,
  parseClaudeStreamJson,
  parseCodexJsonl,
  parseOmpJsonl,
  runAntigravity,
  runClaudeCode,
  runCodex,
  runDirectApi,
  runOmpRunner,
  runReadOnlyTool,
} from "./index.ts";

describe("CLI runner argument builders", () => {
  test("claude-code builds read-only stream-json invocation with stripped provider prefix", () => {
    const args = claudeArgs("claude", {
      model: "anthropic/claude-sonnet-5-5",
      thinking: "medium",
      files: ["/tmp/prompt.md"],
      instruction: "Return JSON.",
      cwd: "/repo",
    });
    expect(args[0]).toBe("claude");
    expect(args).toContain("-p");
    expect(args).toContain("--output-format");
    expect(args).toContain("stream-json");
    expect(args).toContain("--tools");
    expect(args).toContain("Read,Grep,Glob");
    expect(args).toContain("--model");
    expect(args).toContain("claude-sonnet-5-5");
    expect(args).toContain("--effort");
    expect(args).toContain("medium");
    expect(args).toContain("--add-dir");
    expect(args).toContain("/tmp");
    // The prompt must follow `--`: `--add-dir` is variadic and would otherwise swallow it.
    expect(args.slice(-2, -1)).toEqual(["--"]);
    expect(args.at(-1)).toContain("Return JSON.");
  });

  test("case: PILOT-002 Claude allows only file inspection and no ambient MCP servers", () => {
    const args = claudeArgs("claude", {
      model: "claude-sonnet-5-5",
      thinking: "off",
      files: [],
      instruction: "Review.",
      cwd: "/repo",
    });
    expect(args).toContain("--safe-mode");
    expect(args).toContain("--disable-slash-commands");
    expect(args).toContain("--strict-mcp-config");
    const option = (name: string) => {
      const index = args.indexOf(name);
      expect(index).toBeGreaterThan(0);
      return args[index + 1];
    };
    expect(JSON.parse(option("--mcp-config")!)).toEqual({ mcpServers: {} });
    expect(option("--model")).toBe("claude-sonnet-5-5");
    expect(option("--permission-mode")).toBe("dontAsk");
    expect(option("--tools")?.split(",").sort()).toEqual(["Glob", "Grep", "Read"]);
    expect(option("--allowedTools")?.split(",").sort()).toEqual(["Glob", "Grep", "Read"]);
    expect(args).not.toContain("--dangerously-skip-permissions");
  });

  test("codex builds read-only sandboxed exec invocation using stdin marker", () => {
    const args = codexArgs("codex", {
      model: "openai-codex/gpt-6.1-sol",
      thinking: "high",
      files: [],
      instruction: "Return JSON.",
      cwd: "/repo",
    });
    expect(args.slice(0, 6)).toEqual(["codex", "exec", "--json", "--ephemeral", "--sandbox", "read-only"]);
    expect(args).toContain("-m");
    expect(args).toContain("gpt-6.1-sol");
    expect(args).toContain('model_reasoning_effort="high"');
    expect(args.at(-1)).toBe("-");
    expect(args).not.toContain("Return JSON.");
  });

  test("omp agentArgs includes omp-output-cap extension and never omp-deepinfra", () => {
    const args = agentArgs("omp", "open-review-bot", {
      model: "anthropic/claude-sonnet-5-5",
      thinking: "medium",
      files: ["/tmp/prompt.md"],
      instruction: "Return JSON.",
    });
    const extIdx = args.indexOf("--extension");
    expect(extIdx).toBeGreaterThan(-1);
    expect(args[extIdx + 1]).toEndWith("src/lib/omp-output-cap.ts");
    expect(args.join(" ")).not.toContain("omp-deepinfra.ts");
  });

  test("antigravity builds plan-mode sandboxed print invocation", () => {
    const args = antigravityArgs("agy", {
      model: "google/gemini-3-pro",
      thinking: "medium",
      files: [],
      instruction: "Return JSON.",
      cwd: "/repo",
      maxTimeSec: 120,
    });
    expect(args).toContain("--print");
    expect(args).toContain("--mode");
    expect(args).toContain("plan");
    expect(args).toContain("--sandbox");
    expect(args).toContain("--model");
    expect(args).toContain("gemini-3-pro");
    expect(args).toContain("--effort");
    expect(args).toContain("medium");
  });
});

describe("stream-json parsers", () => {
  test("parses Claude Code stream-json result and usage", () => {
    const stdout = [
      JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-5-5", content: [{ type: "text", text: "{\"ok\":true}" }] } }),
      JSON.stringify({ type: "result", result: "{\"ok\":true}", num_turns: 2, total_cost_usd: 0.042, usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 500, cache_creation_input_tokens: 100 } }),
    ].join("\n");
    const parsed = parseClaudeStreamJson(stdout);
    expect(parsed.text).toBe("{\"ok\":true}");
    expect(parsed.turns).toBe(2);
    expect(parsed.provider_model).toBe("anthropic/claude-sonnet-5-5");
    expect(parsed.usage).toEqual({ input: 1000, output: 200, cacheRead: 500, cacheWrite: 100, cost: 0.042 });
  });

  test("parses Codex JSONL messages and token usage", () => {
    const stdout = [
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "{\"verdict\":\"confirmed\"}" } }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 800, cached_input_tokens: 300, output_tokens: 120 } }),
    ].join("\n");
    const parsed = parseCodexJsonl(stdout, "openai/gpt-6.1-sol");
    expect(parsed.text).toBe("{\"verdict\":\"confirmed\"}");
    expect(parsed.turns).toBe(1);
    expect(parsed.usage).toEqual({ input: 500, output: 120, cacheRead: 300, cacheWrite: 0, cost: 0 });
  });

  test("parses Antigravity stream-json and OMP JSONL", () => {
    const agyOut = JSON.stringify({ type: "result", result: "{\"done\":1}", usage: { input_tokens: 50, output_tokens: 10 } });
    expect(parseAntigravityJsonl(agyOut).text).toBe("{\"done\":1}");
    const ompOut = JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_end", content: "{\"x\":2}" } });
    expect(parseOmpJsonl(ompOut).text).toBe("{\"x\":2}");
    expect(extractJsonObject("```json\n{\"a\": 1}\n```")).toEqual({ a: 1 });
  });
});

describe("direct-api runner (Grok / OpenAI-compatible + read-only tool loop)", () => {
  test("jails read_file strictly inside cwd and supports tool-call round-trip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orb-runner-"));
    try {
      writeFileSync(join(dir, "sample.ts"), "export const answer = 42;\n");
      const escaped = await runReadOnlyTool(dir, "read_file", { path: "../etc/passwd" });
      expect(escaped).toContain("outside workspace");

      let calls = 0;
      const fakeFetch: typeof fetch = (async (_url, init) => {
        calls++;
        const req = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
        if (calls === 1) {
          return new Response(JSON.stringify({
            choices: [{
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "tc_1", function: { name: "read_file", arguments: JSON.stringify({ path: "sample.ts" }) } }],
              },
            }],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          }), { status: 200 });
        }
        const toolMsg = req.messages.find(m => m.role === "tool");
        expect(toolMsg?.content).toContain("answer = 42");
        return new Response(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "{\"found\":42}" } }],
          usage: { prompt_tokens: 150, completion_tokens: 15 },
        }), { status: 200 });
      }) as typeof fetch;

      const run = await runDirectApi({
        model: "xai/grok-4.6",
        thinking: "medium",
        files: [],
        instruction: "Read sample.ts and return JSON.",
        cwd: dir,
        fetchFn: fakeFetch,
        env: { XAI_API_KEY: "test-key" },
      });
      expect(run.ok).toBe(true);
      expect(run.runner).toBe("direct-api");
      expect(run.turns).toBe(2);
      expect(extractJsonObject(run.text)).toEqual({ found: 42 });
      expect(run.usage.input).toBe(250);
      expect(run.usage.output).toBe(35);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects symlink escapes and .. globs in read-only tools", async () => {
    const base = mkdtempSync(join(tmpdir(), "orb-jail-"));
    try {
      const outside = join(base, "outside");
      const cwd = join(base, "repo");
      mkdirSync(outside);
      mkdirSync(cwd);
      writeFileSync(join(outside, "secret.txt"), "TOP_SECRET\n");
      writeFileSync(join(cwd, "ok.ts"), "export const ok = 1;\n");
      symlinkSync(join(outside, "secret.txt"), join(cwd, "leak.txt"));
      symlinkSync(outside, join(cwd, "leakdir"));

      expect(await runReadOnlyTool(cwd, "read_file", { path: "leak.txt" })).toContain("outside workspace");
      expect(await runReadOnlyTool(cwd, "read_file", { path: "leakdir/secret.txt" })).toContain("outside workspace");
      expect(await runReadOnlyTool(cwd, "read_file", { path: "leakdir/missing.txt" })).toContain("outside workspace");
      expect(await runReadOnlyTool(cwd, "glob_files", { pattern: "../*" })).toContain("outside workspace");
      expect(await runReadOnlyTool(cwd, "glob_files", { pattern: "sub/../*.ts" })).toContain("outside workspace");
      expect(await runReadOnlyTool(cwd, "glob_files", { pattern: "/etc/*" })).toContain("outside workspace");
      expect(await runReadOnlyTool(cwd, "grep_files", { pattern: "TOP_SECRET" })).toBe("(no matches)");
      expect(await runReadOnlyTool(cwd, "grep_files", { pattern: "TOP_SECRET", path: "leakdir" })).toContain("outside workspace");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("grep_files rejects oversized patterns, nested quantifiers, truncates long lines, and respects time budget", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orb-grep-guard-"));
    try {
      writeFileSync(
        join(dir, "sample.ts"),
        `const prefix = "ok";\n${"x".repeat(4500)}TAIL_TOKEN\n`,
      );

      const longPattern = "a".repeat(501);
      expect(await runReadOnlyTool(dir, "grep_files", { pattern: longPattern })).toContain("exceeds maximum length");

      for (const bad of ["(a+)+", "(\\w+)*", "([a-z]{1,})+", "((a+)b)+", "(a+ )+"]) {
        const res = await runReadOnlyTool(dir, "grep_files", { pattern: bad });
        expect(res).toContain("nested quantifiers");
      }

      // Safe patterns with escaped parens, char classes, or alternation still work.
      expect(await runReadOnlyTool(dir, "grep_files", { pattern: "(prefix|other)+" })).toContain("sample.ts:1:");
      expect(await runReadOnlyTool(dir, "grep_files", { pattern: "\\(a\\+\\)+" })).toBe("(no matches)");

      // Lines > 4,000 chars are truncated before matching so trailing matches past 4,000 chars do not stall regexes.
      expect(await runReadOnlyTool(dir, "grep_files", { pattern: "TAIL_TOKEN" })).toBe("(no matches)");

      // Enforces per-call wall-clock time budget.
      const timedOut = await runReadOnlyTool(dir, "grep_files", { pattern: "prefix" }, { grepTimeoutMs: 0 });
      expect(timedOut).toContain("timed out");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns ok:false for unknown model, non-OK non-JSON HTTP responses, and max_turns exhaustion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orb-dapi-"));
    try {
      const unknown = await runDirectApi({
        model: "unknown/does-not-exist",
        files: [],
        instruction: "hi",
        cwd: dir,
      });
      expect(unknown.ok).toBe(false);
      expect(unknown.error).toContain("no direct-API model table entry");

      const htmlErrFetch: typeof fetch = (async () => new Response("<html>Bad Gateway</html>", { status: 502 })) as unknown as typeof fetch;
      const badOai = await runDirectApi({
        model: "xai/grok-4.6",
        files: [],
        instruction: "hi",
        cwd: dir,
        fetchFn: htmlErrFetch,
        env: { XAI_API_KEY: "test" },
      });
      expect(badOai.ok).toBe(false);
      expect(badOai.error).toContain("HTTP 502");
      expect(badOai.error).toContain("Bad Gateway");

      const badAnth = await runDirectApi({
        model: "anthropic/claude-sonnet-5-5",
        files: [],
        instruction: "hi",
        cwd: dir,
        fetchFn: htmlErrFetch,
        env: { ANTHROPIC_API_KEY: "test" },
      });
      expect(badAnth.ok).toBe(false);
      expect(badAnth.error).toContain("HTTP 502");
      expect(badAnth.error).toContain("Bad Gateway");

      const loopFetch: typeof fetch = (async () => new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: "Let me check another file...",
            tool_calls: [{ id: "tc_loop", function: { name: "glob_files", arguments: JSON.stringify({ pattern: "**/*" }) } }],
          },
        }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }), { status: 200 })) as unknown as typeof fetch;
      const exhausted = await runDirectApi({
        model: "xai/grok-4.6",
        files: [],
        instruction: "hi",
        cwd: dir,
        fetchFn: loopFetch,
        env: { XAI_API_KEY: "test" },
      }, 2);
      expect(exhausted.ok).toBe(false);
      expect(exhausted.text).toBe("");
      expect(exhausted.turns).toBe(2);
      expect(exhausted.error).toBe("direct-api reached max_turns without a final answer");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CLI runner env forwarding, codex stdin, and empty-output errors", () => {
  // case: RECIPE-002
  test("a finder rejects metered, incomplete or wrong-model CLI answers without losing usage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orb-finder-rejection-"));
    try {
      const req = {
        model: "anthropic/claude-opus-5-5", thinking: "medium", cacheKey: "packet", timeoutMs: 5000,
        prompt: { system: "Find bugs", packet: "A".repeat(150000), suffix: "Return JSON" },
      };
      for (const [apiKeySource, model, subtype, expected] of [
        ["ANTHROPIC_API_KEY", "claude-opus-5-5", "success", "anthropic"],
        ["none", "claude-haiku-5-5", "success", "claude-code"],
        ["none", "claude-opus-5-5", "error_during_execution", "claude-code"],
      ] as const) {
        const bin = join(dir, `${apiKeySource}-${model}`);
        writeFileSync(bin, `#!/usr/bin/env bun
if ((await Bun.stdin.text()).length < 150000) process.exit(1);
console.log(JSON.stringify(${JSON.stringify({ type: "system", subtype: "init", apiKeySource, model })}));
console.log(JSON.stringify(${JSON.stringify({ type: "result", subtype, result: '{"findings":[]}', total_cost_usd: 0.2, usage: { input_tokens: 75 } })}));
`);
        chmodSync(bin, 0o700);
        const answer = await callClaudeFinder(req, bin);
        expect(answer).toMatchObject({ stopReason: "error", text: "", provider: expected, usage: { input: 75, cost: { total: 0.2 } } });
      }
    } finally {
      await Bun.$`trash -- ${dir}`.quiet();
    }
  });

  test("Claude receives the Anthropic key only when API billing is enabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orb-claude-env-"));
    try {
      const bin = join(dir, "fake-claude");
      writeFileSync(bin, `#!/usr/bin/env bun
console.log(JSON.stringify({ type: "result", result: process.env.ANTHROPIC_API_KEY === "test-key" ? "key present" : "key absent" }));
`);
      chmodSync(bin, 0o755);
      const source = `
import { runClaudeCode } from ${JSON.stringify(join(import.meta.dir, "claude-code.ts"))};
const call = { model: "anthropic/test", files: [], instruction: "hi", cwd: ${JSON.stringify(dir)}, bin: ${JSON.stringify(bin)} };
console.log(JSON.stringify([(await runClaudeCode(call)).text, (await runClaudeCode(call, "claude", true)).text]));
`;
      const child = Bun.spawn([process.execPath, "-e", source], {
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, ANTHROPIC_API_KEY: "test-key" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = await new Response(child.stdout).text();
      const stderr = await new Response(child.stderr).text();
      expect({ code: await child.exited, stderr }).toEqual({ code: 0, stderr: "" });
      expect(JSON.parse(stdout)).toEqual(["key absent", "key present"]);
    } finally {
      await Bun.$`trash -- ${dir}`.quiet().nothrow();
    }
  });

  test("codex passes prompt via stdin and forwards env; all CLI runners fail on exit 0 with empty output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orb-cli-runners-"));
    try {
      const promptFile = join(dir, "input.txt");
      writeFileSync(promptFile, "FILE_BODY");

      const codexCapture = join(dir, "codex-stdin.json");
      const fakeCodex = join(dir, "fake-codex");
      writeFileSync(fakeCodex, `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const stdin = readFileSync(0, "utf8");
writeFileSync(${JSON.stringify(codexCapture)}, JSON.stringify({ argv: process.argv.slice(2), stdin, custom: process.env.RUNNER_CUSTOM_ENV ?? null }));
if (process.env.EMPTY_OUT === "1") process.exit(0);
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "{\\"ok\\":true}" } }));
`);
      chmodSync(fakeCodex, 0o755);

      const okCodex = await runCodex({
        model: "openai/gpt-6.1-sol",
        files: [promptFile],
        instruction: "DO_TASK",
        cwd: dir,
        bin: fakeCodex,
        env: { RUNNER_CUSTOM_ENV: "forwarded" },
      });
      expect(okCodex.ok).toBe(true);
      const captured = JSON.parse(await Bun.file(codexCapture).text()) as { argv: string[]; stdin: string; custom: string | null };
      expect(captured.argv.at(-1)).toBe("-");
      expect(captured.stdin).toContain("FILE_BODY");
      expect(captured.stdin).toContain("DO_TASK");
      expect(captured.custom).toBe("forwarded");

      const emptyBin = join(dir, "empty-bin");
      writeFileSync(emptyBin, `#!/usr/bin/env bun
if (process.env.RUNNER_ENV_CHECK !== "ok") process.exit(2);
`);
      chmodSync(emptyBin, 0o755);

      const emptyCodex = await runCodex({ model: "openai/gpt-6.1-sol", files: [], instruction: "hi", cwd: dir, bin: emptyBin, env: { RUNNER_ENV_CHECK: "ok" } });
      expect(emptyCodex.ok).toBe(false);
      expect(emptyCodex.error).toBe("codex exited 0 with empty or unparseable output");

      const emptyClaude = await runClaudeCode({ model: "anthropic/claude-sonnet-5-5", files: [], instruction: "hi", cwd: dir, bin: emptyBin, env: { RUNNER_ENV_CHECK: "ok" } });
      expect(emptyClaude.ok).toBe(false);
      expect(emptyClaude.error).toBe("claude-code exited 0 with empty or unparseable output");

      const emptyOmp = await runOmpRunner({ model: "anthropic/claude-sonnet-5-5", files: [], instruction: "hi", cwd: dir, bin: emptyBin, env: { RUNNER_ENV_CHECK: "ok" } });
      expect(emptyOmp.ok).toBe(false);
      expect(emptyOmp.error).toBe("omp exited 0 with empty or unparseable output");

      const emptyAgy = await runAntigravity({ model: "google/gemini-3-pro", files: [], instruction: "hi", cwd: dir, bin: emptyBin, env: { RUNNER_ENV_CHECK: "ok" } });
      expect(emptyAgy.ok).toBe(false);
      expect(emptyAgy.error).toBe("antigravity exited 0 with empty or unparseable output");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
