import { describe, expect, test } from "bun:test";
import { ProcessLimiter, sanitizeChildEnv, spawnOmp, withProcessPriority } from "./omp-limit.ts";
import outputCap from "./omp-output-cap.ts";
describe("ProcessLimiter", () => {
  test("releases a permit so another waiter's acquire succeeds", async () => {
    const limiter = new ProcessLimiter(1);
    const first = await limiter.acquire();
    expect(first).not.toBeNull();
    let granted = false;
    const second = limiter.acquire().then(release => {
      granted = true;
      return release;
    });
    await Promise.resolve();
    expect(granted).toBe(false);
    first!();
    const release = await second;
    expect(granted).toBe(true);
    release?.();
  });

  test("a changed cap applies to running and waiting callers", async () => {
    const limiter = new ProcessLimiter(2);
    const a = await limiter.acquire();
    const b = await limiter.acquire();
    let granted = 0;
    const waiters = [limiter.acquire(), limiter.acquire()].map(p => p.then(release => { granted++; return release; }));
    limiter.setLimit(1);
    a!();
    await Promise.resolve();
    expect(granted).toBe(0); // two held, cap now 1: a release must not admit a waiter
    limiter.setLimit(3);
    await Promise.resolve();
    expect(granted).toBe(2); // raising the cap admits waiters without a release
    b!();
    for (const release of await Promise.all(waiters)) release?.();
  });

  test("a lower remaining-pass count is served first", async () => {
    const limiter = new ProcessLimiter(1);
    const hold = await limiter.acquire();
    const order: number[] = [];
    const late = limiter.acquire(undefined, 40).then(release => {
      order.push(40);
      release?.();
    });
    const early = limiter.acquire(undefined, 1).then(release => {
      order.push(1);
      release?.();
    });
    hold?.();
    await Promise.all([late, early]);
    expect(order).toEqual([1, 40]);
  });

  test("withProcessPriority is visible to acquire when no explicit priority is passed", async () => {
    const limiter = new ProcessLimiter(1);
    const hold = await limiter.acquire();
    const order: number[] = [];
    const high = limiter.acquire(undefined, 99).then(release => {
      order.push(99);
      release?.();
    });
    const low = withProcessPriority(2, () => limiter.acquire()).then(release => {
      order.push(2);
      release?.();
    });
    hold?.();
    await Promise.all([high, low]);
    expect(order).toEqual([2, 99]);
  });
});

describe("sanitizeChildEnv and spawnOmp", () => {
  test("strips server secrets while preserving allowlisted vars and merging overrides", () => {
    const sanitized = sanitizeChildEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/bot",
        USER: "bot",
        TMPDIR: "/tmp",
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        TERM: "xterm-256color",
        XDG_CONFIG_HOME: "/home/bot/.config",
        ANTHROPIC_API_KEY: "anth-key",
        OPENAI_API_KEY: "oai-key",
        XAI_API_KEY: "xai-key",
        OPENROUTER_API_KEY: "or-key",
        DEEPINFRA_API_KEY: "di-key",
        REFUSELESS_API_KEY: "ref-key",
        CLAUDE_CONFIG_DIR: "/tmp/claude",
        CODEX_HOME: "/tmp/codex",
        OMP_PROFILE: "open-review-bot",
        AGY_HOME: "/tmp/agy",
        GITHUB_APP_PRIVATE_KEY: "pem-secret",
        GITHUB_APP_ID: "12345",
        REVIEW_BOT_TOKEN_SHA256_DEV: "deadbeef",
        FLUX_REVIEW_TOKEN_ALICE: "tok-secret",
        FLUX_REVIEW_OPENAI_DECISIONS_API_KEY: "dec-secret",
        UNRELATED_HOST_SECRET: "host-secret",
      },
      { XAI_API_KEY: "override-xai", CUSTOM_CALL_ENV: "yes", USER: undefined },
      { PI_AUTO_QA: "0" },
    );
    expect(sanitized.PATH).toBe("/usr/bin");
    expect(sanitized.HOME).toBe("/home/bot");
    expect(sanitized.USER).toBeUndefined();
    expect(sanitized.LC_ALL).toBe("C.UTF-8");
    expect(sanitized.XDG_CONFIG_HOME).toBe("/home/bot/.config");
    expect(sanitized.ANTHROPIC_API_KEY).toBe("anth-key");
    expect(sanitized.OPENAI_API_KEY).toBe("oai-key");
    expect(sanitized.XAI_API_KEY).toBe("override-xai");
    expect(sanitized.OPENROUTER_API_KEY).toBe("or-key");
    expect(sanitized.DEEPINFRA_API_KEY).toBe("di-key");
    expect(sanitized.REFUSELESS_API_KEY).toBe("ref-key");
    expect(sanitized.CLAUDE_CONFIG_DIR).toBe("/tmp/claude");
    expect(sanitized.CODEX_HOME).toBe("/tmp/codex");
    expect(sanitized.OMP_PROFILE).toBe("open-review-bot");
    expect(sanitized.AGY_HOME).toBe("/tmp/agy");
    expect(sanitized.CUSTOM_CALL_ENV).toBe("yes");
    expect(sanitized.PI_AUTO_QA).toBe("0");
    expect(sanitized.GITHUB_APP_PRIVATE_KEY).toBeUndefined();
    expect(sanitized.GITHUB_APP_ID).toBeUndefined();
    expect(sanitized.REVIEW_BOT_TOKEN_SHA256_DEV).toBeUndefined();
    expect(sanitized.FLUX_REVIEW_TOKEN_ALICE).toBeUndefined();
    expect(sanitized.FLUX_REVIEW_OPENAI_DECISIONS_API_KEY).toBeUndefined();
    expect(sanitized.UNRELATED_HOST_SECRET).toBeUndefined();
  });

  test("spawnOmp does not inject --extension, isolates process.env secrets, and pipes stdin", async () => {
    const prevPriv = process.env.GITHUB_APP_PRIVATE_KEY;
    const prevTok = process.env.FLUX_REVIEW_TOKEN_TEST;
    process.env.GITHUB_APP_PRIVATE_KEY = "leak-check-pem";
    process.env.FLUX_REVIEW_TOKEN_TEST = "leak-check-tok";
    try {
      const script = [
        "const fs = require('node:fs');",
        "const input = fs.readFileSync(0, 'utf8');",
        "console.log(JSON.stringify({",
        "  argv: process.argv.slice(1),",
        "  stdin: input,",
        "  priv: process.env.GITHUB_APP_PRIVATE_KEY ?? null,",
        "  tok: process.env.FLUX_REVIEW_TOKEN_TEST ?? null,",
        "  custom: process.env.CALL_OVERRIDE ?? null,",
        "}));",
      ].join(" ");
      const run = await spawnOmp([process.execPath, "-e", script, "--", "-p", "hello"], {
        cwd: process.cwd(),
        timeoutSec: 5,
        stdin: "prompt-over-stdin",
        env: { CALL_OVERRIDE: "ok" },
      });
      expect(run.code).toBe(0);
      const parsed = JSON.parse(run.stdout.trim()) as {
        argv: string[];
        stdin: string;
        priv: string | null;
        tok: string | null;
        custom: string | null;
      };
      expect(parsed.argv).toEqual(["-p", "hello"]);
      expect(parsed.stdin).toBe("prompt-over-stdin");
      expect(parsed.priv).toBeNull();
      expect(parsed.tok).toBeNull();
      expect(parsed.custom).toBe("ok");
    } finally {
      if (prevPriv === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY;
      else process.env.GITHUB_APP_PRIVATE_KEY = prevPriv;
      if (prevTok === undefined) delete process.env.FLUX_REVIEW_TOKEN_TEST;
      else process.env.FLUX_REVIEW_TOKEN_TEST = prevTok;
    }
  });
});

test("omp-output-cap honors OPEN_REVIEW_BOT_MAX_OUTPUT_TOKENS across unsuffixed providers", () => {
  const prevNew = process.env.OPEN_REVIEW_BOT_MAX_OUTPUT_TOKENS;
  const prevOld = process.env.FLUX_REVIEW_OPENROUTER_MAX_OUTPUT_TOKENS;
  process.env.OPEN_REVIEW_BOT_MAX_OUTPUT_TOKENS = "1234";
  delete process.env.FLUX_REVIEW_OPENROUTER_MAX_OUTPUT_TOKENS;
  try {
    let handler: ((event: { payload: unknown }, ctx: { model?: { provider?: string } }) => unknown) | undefined;
    outputCap({ on: (_e, fn) => { handler = fn; } });
    for (const provider of ["openrouter", "openrouter-flux", "deepinfra", "openscale", "refuseless"]) {
      const res = handler!({ payload: { max_tokens: 9999 } }, { model: { provider } }) as { max_tokens: number };
      expect(res.max_tokens).toBe(1234);
    }
    expect(handler!({ payload: { max_tokens: 9999 } }, { model: { provider: "anthropic" } })).toBeUndefined();
  } finally {
    if (prevNew === undefined) delete process.env.OPEN_REVIEW_BOT_MAX_OUTPUT_TOKENS;
    else process.env.OPEN_REVIEW_BOT_MAX_OUTPUT_TOKENS = prevNew;
    if (prevOld === undefined) delete process.env.FLUX_REVIEW_OPENROUTER_MAX_OUTPUT_TOKENS;
    else process.env.FLUX_REVIEW_OPENROUTER_MAX_OUTPUT_TOKENS = prevOld;
  }
});
