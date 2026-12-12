import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { missingOpenAIDecisionsKey } from "./cli.ts";
import { ROOT, loadGlobalConfig } from "./lib/config.ts";

const defaults = { triage: { enabled: true }, route: { model: "openai" } };
const temps: string[] = [];

afterEach(async () => {
  await Promise.all(temps.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

// case: RECIPE-001
test("the server refuses to start without an OpenAI Decisions key", () => {
  const err = missingOpenAIDecisionsKey({ command: "daemon", stages: defaults, env: {} });
  expect(err).toContain("OPENAI_API_KEY");
  expect(err).toContain("OPENAI_DECISIONS_API_KEY");
  expect(err).toContain("FLUX_REVIEW_OPENAI_DECISIONS_API_KEY");
  for (const command of ["poll", "enqueue"] as const) {
    expect(missingOpenAIDecisionsKey({ command, stages: defaults, env: {} })).toContain("OPENAI_API_KEY");
  }
});

// case: RECIPE-001
test("example recipe requires an OpenAI key before daemon review work", async () => {
  const root = await mkdtemp(join(tmpdir(), "orb-cli-"));
  temps.push(root);
  await mkdir(join(root, "config"));
  await copyFile(join(ROOT, "config/open-review-bot.example.yml"), join(root, "config/open-review-bot.yml"));
  const cfg = await loadGlobalConfig(root);
  if (!cfg.stages) throw new Error("missing launch recipe");
  expect(missingOpenAIDecisionsKey({ command: "daemon", stages: cfg.stages, env: {} })).toContain("OPENAI_API_KEY");
});

// case: RECIPE-001
test("any OpenAI Decisions key alias is enough to start default review work", () => {
  for (const name of ["OPENAI_API_KEY", "OPENAI_DECISIONS_API_KEY", "FLUX_REVIEW_OPENAI_DECISIONS_API_KEY"]) {
    expect(missingOpenAIDecisionsKey({ command: "daemon", stages: defaults, env: { [name]: "test" } })).toBeNull();
  }
  expect(missingOpenAIDecisionsKey({ command: "daemon", stages: defaults, env: { OPENAI_API_KEY: "  " } })).toContain("OPENAI_API_KEY");
});

test("local read commands do not need an OpenAI key", () => {
  for (const command of ["status", "render", "post-dry", "janitor", "finding", "check", "help"]) {
    expect(missingOpenAIDecisionsKey({ command, stages: defaults, env: {} })).toBeNull();
  }
});

test("both stages off or a non-OpenAI route skip the OpenAI key", () => {
  const off = { triage: { enabled: false }, route: { model: "rules" } };
  expect(missingOpenAIDecisionsKey({ command: "daemon", stages: off, env: {} })).toBeNull();
  expect(missingOpenAIDecisionsKey({ command: "daemon", stages: { route: { model: "rules" } }, env: {} })).toContain("OPENAI_API_KEY");
  expect(missingOpenAIDecisionsKey({ command: "daemon", stages: { triage: { enabled: false }, route: { model: "jev" } }, env: {} })).toBeNull();
  expect(missingOpenAIDecisionsKey({ command: "daemon", stages: { triage: { enabled: false }, route: { model: "rules+jev" } }, env: {} })).toBeNull();
  expect(missingOpenAIDecisionsKey({ command: "daemon", stages: { triage: { enabled: false }, route: { model: "openai" } }, env: {} })).toContain("OPENAI_API_KEY");
});
