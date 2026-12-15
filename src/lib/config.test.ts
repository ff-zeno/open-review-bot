import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { jobId, loadGlobalConfig, loadRepos } from "./config.ts";

const temps: string[] = [];

afterEach(async () => {
  await Promise.all(temps.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function writeRepos(body: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "flux-review-cfg-"));
  temps.push(root);
  await mkdir(join(root, "config"), { recursive: true });
  await writeFile(join(root, "config", "repos.yml"), body, "utf8");
  return root;
}

function repoYaml(laneBlock: string, laneName = "correctness"): string {
  return `repos:
  acme/demo:
    base_branches: [main]
    clone_url: /tmp/demo
    pack: go
    max_inline: 15
    gitleaks_config: null
    lanes:
      ${laneName}:
${laneBlock}
`;
}

const okLane = `        triggers: ["**/*.go"]
`;

describe("validateLane via loadRepos", () => {
  test("accepts a lane with triggers only", async () => {
    const root = await writeRepos(repoYaml(okLane));
    const repos = await loadRepos(root);
    expect(repos.get("acme/demo")?.lanes.correctness?.triggers).toEqual(["**/*.go"]);
  });

  test("rejects leftover models on a lane", async () => {
    const root = await writeRepos(
      repoYaml(`        triggers: ["**/*.go"]
        models:
          - { model: "anthropic/claude", thinking: medium }
`),
    );
    await expect(loadRepos(root)).rejects.toThrow(/unknown field models/);
  });

  test("rejects leftover data_class on a lane", async () => {
    const root = await writeRepos(
      repoYaml(`        triggers: ["**/*.go"]
        data_class: trusted
`),
    );
    await expect(loadRepos(root)).rejects.toThrow(/unknown field data_class/);
  });

  test("rejects leftover unknown repo fields", async () => {
    const root = await writeRepos(`repos:
  acme/demo:
    base_branches: [main]
    clone_url: /tmp/demo
    pack: go
    extra_flag: true
    max_inline: 15
    gitleaks_config: null
    lanes:
      correctness:
        triggers: ["**/*.go"]
`);
    await expect(loadRepos(root)).rejects.toThrow(/unknown field extra_flag/);
  });

  test("rejects empty triggers", async () => {
    const root = await writeRepos(
      repoYaml(`        triggers: []
`),
    );
    await expect(loadRepos(root)).rejects.toThrow(/triggers required/);
  });

  test("rejects invalid lane names", async () => {
    const root = await writeRepos(repoYaml(okLane, "Correctness"));
    await expect(loadRepos(root)).rejects.toThrow(/invalid lane name/);
  });

  test("allows hyphenated and digit lane names", async () => {
    const root = await writeRepos(`repos:
  acme/demo:
    base_branches: [main]
    clone_url: /tmp/demo
    pack: go
    max_inline: 15
    gitleaks_config: null
    lanes:
      sql-data:
        triggers: ["**/*.sql"]
      lane9:
        triggers: ["**/*.go"]
`);
    const repos = await loadRepos(root);
    expect(repos.get("acme/demo")?.lanes["sql-data"]?.triggers).toEqual(["**/*.sql"]);
    expect(repos.get("acme/demo")?.lanes["lane9"]?.triggers).toEqual(["**/*.go"]);
  });
});

describe("loadRepos pack field", () => {
  test("rejects a missing pack", async () => {
    const root = await writeRepos(`repos:
  acme/demo:
    base_branches: [main]
    clone_url: /tmp/demo
    max_inline: 15
    gitleaks_config: null
    lanes:
      correctness:
        triggers: ["**/*.go"]
`);
    await expect(loadRepos(root)).rejects.toThrow(/pack required/);
  });

  test("rejects an unknown pack", async () => {
    const root = await writeRepos(`repos:
  acme/demo:
    base_branches: [main]
    clone_url: /tmp/demo
    pack: rust
    max_inline: 15
    gitleaks_config: null
    lanes:
      correctness:
        triggers: ["**/*.go"]
`);
    await expect(loadRepos(root)).rejects.toThrow(/pack must be go\|react-ts/);
  });

  test("accepts pack go", async () => {
    const root = await writeRepos(repoYaml(okLane));
    const repos = await loadRepos(root);
    expect(repos.get("acme/demo")?.pack).toBe("go");
  });
});

test("deadcode module paths accept root and reject unsafe paths", async () => {
  for (const value of [".", "nested/mod"]) {
    const root = await writeRepos(repoYaml(okLane).replace("    lanes:", `    static:\n      rule_pack: rules/example\n      deadcode_modules: [${JSON.stringify(value)}]\n    lanes:`));
    expect((await loadRepos(root)).get("acme/demo")?.static?.deadcode_modules).toEqual([value]);
  }
  for (const value of ["", "..", "../mod", "/absolute", "./mod"]) {
    const root = await writeRepos(repoYaml(okLane).replace("    lanes:", `    static:\n      rule_pack: rules/example\n      deadcode_modules: [${JSON.stringify(value)}]\n    lanes:`));
    await expect(loadRepos(root)).rejects.toThrow("static.deadcode_modules entries must be repo-relative directories");
  }
});

describe("jobId", () => {
  // Collision-safe: the full head SHA, never a shortened display prefix.
  test("lowercases the repo name and keeps the full sha", () => {
    expect(jobId("Acme/Example-Service", 17, "abcdef0123456789")).toBe("example-service-17-abcdef0123456789");
  });

  test("turns runs of characters outside [a-z0-9] into a single dash", () => {
    expect(jobId("acme/foo_bar.baz", 1, "aabbccddeeff99")).toBe("foo-bar-baz-1-aabbccddeeff99");
  });

  test("falls back to repo when the name sanitizes to empty", () => {
    expect(jobId("acme/---", 3, "0123456789ab")).toBe("repo-3-0123456789ab");
  });

  test("keeps digits in the repo name", () => {
    expect(jobId("acme/mod2", 1, "aabbccddeeff99")).toBe("mod2-1-aabbccddeeff99");
    expect(jobId("acme/v9api", 4, "0123456789ab")).toBe("v9api-4-0123456789ab");
  });
});

const STAGES_OK = `pipeline: v1
v1:
  lane_model: { model: openai-codex/gpt-6-luna, thinking: max }
stages:
  route:
    model: rules+jev
    thinking: null
    fallbacks: []
  finders:
    models:
      - { model: openrouter/deepseek/deepseek-v4.1-flash, thinking: low }
    frontier:
      model: xai-oauth/grok-4.7
      thinking: medium
      fallbacks: []
  merge:
    model: openai-codex/gpt-6-luna
    thinking: max
    fallbacks: []
  verify:
    model: anthropic/claude-haiku-5-5
    thinking: null
    fallbacks:
      - { model: openai-codex/gpt-6-luna, thinking: max }
  orchestrate:
    model: anthropic/claude-opus-5-5
    thinking: medium
    fallbacks: []
`;

function globalYaml(extra: string): string {
  return `mode: shadow
work_dir: work
state_db: state.db
omp:
  binary: omp
  profile: review
  coordinator_model: anthropic/claude-opus-5-5
  coordinator_thinking: medium
infisical:
  project_id: x
  env: prod
  path: /flux-review
  anthropic_key_env: A
  github_app_id_env: C
  github_app_private_key_env: D
orca:
  binary: orca
  worktree: path:/tmp
concurrency: 2
poll_interval_s: 60
coordinator_timeout_min: 30
retention:
  run_days: 30
  work_size_cap_gb: 20
${extra}
`;
}

async function writeGlobal(body: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "flux-review-gcfg-"));
  temps.push(root);
  await mkdir(join(root, "config"), { recursive: true });
  await writeFile(join(root, "config", "flux-review.yml"), body, "utf8");
  return root;
}

test("claude code API key option accepts booleans and rejects other values", async () => {
  for (const value of ["true", "false"]) {
    const root = await writeGlobal(globalYaml(`${STAGES_OK}\nrunner:\n  claude_code:\n    use_api_key: ${value}`));
    expect((await loadGlobalConfig(root)).runner?.claude_code?.use_api_key).toBe(value === "true");
  }
  const root = await writeGlobal(globalYaml(`${STAGES_OK}\nrunner:\n  claude_code:\n    use_api_key: "yes"`));
  await expect(loadGlobalConfig(root)).rejects.toThrow("runner.claude_code.use_api_key must be a boolean");
});

test("tool memory limit defaults and validates MiB", async () => {
  expect((await loadGlobalConfig(await writeGlobal(globalYaml(STAGES_OK)))).tool_memory_max_mb).toBe(5120);
  expect((await loadGlobalConfig(await writeGlobal(globalYaml(`tool_memory_max_mb: 3072\n` + STAGES_OK)))).tool_memory_max_mb).toBe(3072);
  for (const value of ["0", "-1", "1.5", '"large"', "1048577"]) {
    await expect(loadGlobalConfig(await writeGlobal(globalYaml(`tool_memory_max_mb: ` + value + "\n" + STAGES_OK)))).rejects.toThrow("tool_memory_max_mb");
  }
});

// case: RECIPE-002
test("older configs never opt into subscription billing and ambiguous settings are rejected", async () => {
  const original = await loadGlobalConfig(await writeGlobal(globalYaml(STAGES_OK)));
  expect(original.stages?.finders.claude_code_on_credit_exhaustion).toBe(false);
  const invalid = STAGES_OK.replace("finders:", 'finders:\n    claude_code_on_credit_exhaustion: "true"');
  await expect(loadGlobalConfig(await writeGlobal(globalYaml(invalid)))).rejects.toThrow("claude_code_on_credit_exhaustion");
});

describe("loadGlobalConfig pipeline and stages", () => {
  test("rejects removed subscription_fallbacks and triage model keys", async () => {
    const fallbacks = STAGES_OK.replace("stages:", "stages:\n  subscription_fallbacks:\n    opencode-go/deepseek-v4.1-flash: refuseless-flux/deepseek-v4.1-flash-fast");
    await expect(loadGlobalConfig(await writeGlobal(globalYaml(fallbacks))))
      .rejects.toThrow("stages unknown field subscription_fallbacks");
    for (const key of ["model: openrouter-flux/z-ai/glm-5.3-flash", "thinking: low", "fallbacks: []"]) {
      const triage = STAGES_OK.replace("stages:", `stages:\n  triage:\n    ${key}`);
      await expect(loadGlobalConfig(await writeGlobal(globalYaml(triage))))
        .rejects.toThrow(`stages.triage unknown field ${key.split(":")[0]}`);
    }
  });

  test("defaults to an isolated named profile and accepts an explicit profile", async () => {
    const yaml = globalYaml(STAGES_OK);
    const defaults = await loadGlobalConfig(await writeGlobal(yaml));
    expect(defaults.omp?.v2_profile).toBe("open-review-bot");
    const cfg = await loadGlobalConfig(await writeGlobal(yaml.replace("omp:\n", "omp:\n  v2_profile: flux-custom\n")));
    expect(cfg.omp?.v2_profile).toBe("flux-custom");
    for (const line of ["v2_profile: default profile", "v2_profile: ''"]) {
      await expect(loadGlobalConfig(await writeGlobal(yaml.replace("omp:\n", `omp:\n  ${line}\n`)))).rejects.toThrow();
    }
  });

  test("defaults mention_handle to open-review-bot and parses review_since", async () => {
    const cfg = await loadGlobalConfig(await writeGlobal(globalYaml(STAGES_OK)));
    expect(cfg.mention_handle).toBe("open-review-bot");
    expect(cfg.review_since).toBeNull();
    const withSince = await loadGlobalConfig(
      await writeGlobal(globalYaml(`mention_handle: acme-bot\nreview_since: "2026-10-21T00:00:00.000Z"\n${STAGES_OK}`)),
    );
    expect(withSince.mention_handle).toBe("acme-bot");
    expect(withSince.review_since).toBe("2026-10-21T00:00:00.000Z");
    await expect(loadGlobalConfig(await writeGlobal(globalYaml(`mention_handle: "not valid"\n${STAGES_OK}`)))).rejects.toThrow(
      /mention_handle/,
    );
    await expect(loadGlobalConfig(await writeGlobal(globalYaml(`review_since: "next tuesday"\n${STAGES_OK}`)))).rejects.toThrow(
      /review_since/,
    );
  });
  test("defaults pipeline to v2 and loads the stage table", async () => {
    const root = await writeGlobal(globalYaml(STAGES_OK.replace("pipeline: v1\n", "")));
    const cfg = await loadGlobalConfig(root);
    expect(cfg.pipeline).toBe("v2");
    expect(cfg.stages?.verify.model).toBe("anthropic/claude-haiku-5-5");
    expect(cfg.stages?.verify.thinking).toBeNull();
    expect(cfg.stages?.verify.fallbacks[0]?.model).toBe("openai-codex/gpt-6-luna");
    expect(cfg.stages?.merge.model).toBe("openai-codex/gpt-6-luna");
    expect(cfg.stages?.orchestrate.model).toBe("anthropic/claude-opus-5-5");
    expect(cfg.stages?.orchestrate.thinking).toBe("medium");
    expect(cfg.stages?.route.model).toBe("rules+jev");
    expect(cfg.stages?.finders.models).toHaveLength(1);
  });

  test("accepts pipeline v2", async () => {
    const root = await writeGlobal(globalYaml(STAGES_OK.replace("pipeline: v1", "pipeline: v2")));
    expect((await loadGlobalConfig(root)).pipeline).toBe("v2");
  });

  test("rejects an unknown pipeline value", async () => {
    const root = await writeGlobal(globalYaml(STAGES_OK.replace("pipeline: v1", "pipeline: v3")));
    await expect(loadGlobalConfig(root)).rejects.toThrow(/pipeline must be v1\|v2/);
  });

  test("rejects missing stages", async () => {
    const root = await writeGlobal(globalYaml("pipeline: v1\nv1:\n  lane_model: { model: openai-codex/gpt-6-luna, thinking: max }\n"));
    await expect(loadGlobalConfig(root)).rejects.toThrow(/stages must be a mapping/);
  });

  test("verify concurrency/timeout_s/retries default, accept bounds, reject out of range", async () => {
    const omit = (await loadGlobalConfig(await writeGlobal(globalYaml(STAGES_OK)))).stages?.verify;
    expect([omit?.concurrency, omit?.timeout_s, omit?.retries]).toEqual([4, 300, 1]);
    const withField = (k: string, n: string) => STAGES_OK.replace("  verify:\n", `  verify:\n    ${k}: ${n}\n`);
    const cases: [string, string, string[], RegExp][] = [
      ["concurrency", "16", ["0", "17", "2.5", "x"], /concurrency must be an integer 1\.\.16/],
      ["timeout_s", "30", ["29", "3601", "x"], /timeout_s must be an integer 30\.\.3600/],
      ["retries", "0", ["-1", "4", "x"], /retries must be an integer 0\.\.3/],
    ];
    for (const [k, ok, bads, re] of cases) {
      const v = (await loadGlobalConfig(await writeGlobal(globalYaml(withField(k, ok))))).stages?.verify as unknown as Record<string, number>;
      expect(v[k]).toBe(Number(ok));
      for (const bad of bads) {
        await expect(loadGlobalConfig(await writeGlobal(globalYaml(withField(k, bad))))).rejects.toThrow(re);
      }
    }
  });

  test("finders timeout_s defaults to 600, accepts 30..3600, rejects out of range", async () => {
    expect((await loadGlobalConfig(await writeGlobal(globalYaml(STAGES_OK)))).stages?.finders.timeout_s).toBe(600);
    const withTimeout = (n: string) => STAGES_OK.replace("  finders:\n", `  finders:\n    timeout_s: ${n}\n`);
    for (const ok of ["30", "3600"]) {
      expect((await loadGlobalConfig(await writeGlobal(globalYaml(withTimeout(ok))))).stages?.finders.timeout_s).toBe(Number(ok));
    }
    for (const bad of ["29", "3601", "2.5", "x"]) {
      await expect(loadGlobalConfig(await writeGlobal(globalYaml(withTimeout(bad))))).rejects.toThrow(
        /stages\.finders\.timeout_s must be an integer 30\.\.3600/,
      );
    }
  });

  test("allows omitted or null finder frontier without adding a model", async () => {
    const frontier = `    frontier:
      model: xai-oauth/grok-4.7
      thinking: medium
      fallbacks: []
`;
    for (const replacement of ["", "    frontier: null\n"]) {
      const yaml = STAGES_OK.replace(frontier, replacement);
      const stage = (await loadGlobalConfig(await writeGlobal(globalYaml(yaml)))).stages!.finders;
      expect(stage.frontier).toBeNull();
      expect(stage.models).toHaveLength(1);
    }
  });

  test("finder execution controls default and accept explicit values", async () => {
    const defaults = (await loadGlobalConfig(await writeGlobal(globalYaml(STAGES_OK)))).stages!;
    expect(defaults.finders.concurrency).toBe(8);
    for (const concurrency of [1, 16]) {
      const yaml = STAGES_OK.replace("  finders:\n", `  finders:\n    concurrency: ${concurrency}\n`);
      const stage = (await loadGlobalConfig(await writeGlobal(globalYaml(yaml)))).stages!.finders;
      expect(stage.concurrency).toBe(concurrency);
    }
  });

  test("rejects invalid finder execution controls", async () => {
    for (const value of ["0", "17", "1.5", '"8"', "true"]) {
      const yaml = STAGES_OK.replace("  finders:\n", `  finders:\n    concurrency: ${value}\n`);
      await expect(loadGlobalConfig(await writeGlobal(globalYaml(yaml)))).rejects.toThrow(/concurrency must be an integer 1\.\.16/);
    }
  });

  test("rejects unknown keys in every stage and finder frontier", async () => {
    for (const stage of ["route", "finders", "merge", "verify", "orchestrate"]) {
      const yaml = STAGES_OK.replace(`  ${stage}:\n`, `  ${stage}:\n    timeout: 900\n`);
      await expect(loadGlobalConfig(await writeGlobal(globalYaml(yaml)))).rejects.toThrow(`stages.${stage} unknown field timeout`);
    }
    const yaml = STAGES_OK.replace("    frontier:\n", "    frontier:\n      timeout: 900\n");
    await expect(loadGlobalConfig(await writeGlobal(globalYaml(yaml)))).rejects.toThrow("stages.finders.frontier unknown field timeout");
  });

  test("rejects unknown keys in model picks and every fallback mapping", async () => {
    const modelPick = STAGES_OK.replace("thinking: low }", "thinking: low, typo: true }");
    await expect(loadGlobalConfig(await writeGlobal(globalYaml(modelPick)))).rejects.toThrow("stages.finders.models[0] unknown field typo");
    for (const stage of ["route", "merge", "orchestrate"]) {
      const start = STAGES_OK.indexOf(`  ${stage}:\n`);
      const fallback = STAGES_OK.indexOf("    fallbacks: []", start);
      const yaml = STAGES_OK.slice(0, fallback) + STAGES_OK.slice(fallback).replace(
        "    fallbacks: []", "    fallbacks:\n      - { model: anthropic/claude, typo: true }",
      );
      await expect(loadGlobalConfig(await writeGlobal(globalYaml(yaml)))).rejects.toThrow(`stages.${stage}.fallbacks[0] unknown field typo`);
    }
    const verify = STAGES_OK.replace("      - { model: openai-codex/gpt-6-luna, thinking: max }", "      - { model: openai-codex/gpt-6-luna, thinking: max, typo: true }");
    await expect(loadGlobalConfig(await writeGlobal(globalYaml(verify)))).rejects.toThrow("stages.verify.fallbacks[0] unknown field typo");
    const frontier = STAGES_OK.replace("      fallbacks: []", "      fallbacks:\n        - { model: anthropic/claude, typo: true }");
    await expect(loadGlobalConfig(await writeGlobal(globalYaml(frontier)))).rejects.toThrow("stages.finders.frontier.fallbacks[0] unknown field typo");
  });

  test("rejects a verify model without a provider slash", async () => {
    const root = await writeGlobal(globalYaml(STAGES_OK.replace("anthropic/claude-haiku-5-5", "haiku-5-5")));
    await expect(loadGlobalConfig(root)).rejects.toThrow(/model must be provider\/id/);
  });

  test("rejects invalid thinking", async () => {
    const root = await writeGlobal(globalYaml(STAGES_OK.replace("thinking: medium", "thinking: extreme")));
    await expect(loadGlobalConfig(root)).rejects.toThrow(/thinking invalid/);
  });

  test("rejects empty finders.models", async () => {
    const root = await writeGlobal(globalYaml(STAGES_OK.replace(
      `    models:
      - { model: openrouter/deepseek/deepseek-v4.1-flash, thinking: low }`,
      "    models: []",
    )));
    await expect(loadGlobalConfig(root)).rejects.toThrow(/finders.models must be a non-empty list/);
  });

  test("rejects leftover trusted_models", async () => {
    const root = await writeGlobal(globalYaml(STAGES_OK.replace(
      "    models:",
      "    trusted_models:\n      - { model: openrouter/z-ai/glm-5.3-flash, thinking: low }\n    models:",
    )));
    await expect(loadGlobalConfig(root)).rejects.toThrow(/unknown field trusted_models/);
  });

  test("rejects an unknown route model", async () => {
    const root = await writeGlobal(globalYaml(STAGES_OK.replace("model: rules+jev", "model: nemotron")));
    await expect(loadGlobalConfig(root)).rejects.toThrow(/stages.route.model must be/);
  });

});

test("OMP process limit accepts positive integers and rejects invalid limits", async () => {
  const yaml = globalYaml(STAGES_OK);
  for (const value of ["0", "-1", "1.5", '"14"', "true"]) {
    await expect(loadGlobalConfig(await writeGlobal(yaml.replace("concurrency: 2", `concurrency: 2\nomp_process_limit: ${value}`)))).rejects.toThrow(/omp_process_limit must be an integer/);
  }
  const cfg = await loadGlobalConfig(await writeGlobal(yaml.replace("concurrency: 2", "concurrency: 2\nomp_process_limit: 3")));
  expect(cfg.omp_process_limit).toBe(3);
});

test("retention defaults run_days to 7 and abandon_hours to 24", async () => {
  const root = await writeGlobal(globalYaml(STAGES_OK).replace(
    `retention:
  run_days: 30
  work_size_cap_gb: 20
`,
    `retention:
  work_size_cap_gb: 20
`,
  ));
  const cfg = await loadGlobalConfig(root);
  expect(cfg.retention).toEqual({ run_days: 7, work_size_cap_gb: 20, abandon_hours: 24 });
});

