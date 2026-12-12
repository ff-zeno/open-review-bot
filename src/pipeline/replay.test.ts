import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFinderRun } from "./replay.ts";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

async function makeSyntheticRun(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "replay-"));
  dirs.push(dir);
  await mkdir(join(dir, "raw"), { recursive: true });
  const manifest = {
    schema_version: 1,
    job_id: "example-service-42-aaaaaaaaaaaaaaaa",
    repo: "acme/example-service",
    pr: 42,
    head_sha: "a".repeat(40),
    base_sha: "b".repeat(40),
    base_ref: "main",
    created_at: "2026-01-01T00:00:00.000Z",
    max_inline: 15,
    lanes: ["correctness", "contracts", "deploy", "security"].map(id => ({
      id,
      lane: id,
      status: "run",
      agent: "lane-trusted",
      model: "refuseless/deepseek-v4.1-flash-fast",
      task_agent: "lane-trusted--refuseless--deepseek-v4-1-flash-fast--low",
      task: `prompts/${id}.md`,
      packet: `packets/${id}.md`,
      output_schema: "schemas/findings.schema.json",
      redacted: false,
      matched_files: ["src/a.go"],
    })),
  };
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
  await writeFile(join(dir, "raw/correctness.json"), "{not json");
  await writeFile(join(dir, "raw/contracts.json"), JSON.stringify({ error: "timeout" }));
  await writeFile(join(dir, "raw/security.json"), JSON.stringify({ lane: "security", model: "refuseless/deepseek-v4.1-flash-fast", approve: true, findings: [] }));
  return dir;
}

describe("loadFinderRun", () => {
  test("replays lanes; corrupt and error lanes become error outcomes, missing lanes are absent", async () => {
    const dir = await makeSyntheticRun();
    const { manifest, laneResults } = await loadFinderRun(dir);
    expect(manifest.pr).toBe(42);
    expect(laneResults.get("correctness")).toEqual({ error: "invalid_output" });
    expect(laneResults.get("contracts")).toEqual({ error: "timeout" });
    expect(laneResults.has("deploy")).toBe(false);
    expect(laneResults.has("static")).toBe(false);
    const ok = [...laneResults.values()].filter(r => !("error" in r && !("findings" in r)));
    expect(ok.length).toBe(1);
  });
  test("rejects a missing manifest", async () => {
    const dir = await mkdtemp(join(tmpdir(), "replay-"));
    dirs.push(dir);
    await expect(loadFinderRun(dir)).rejects.toThrow(/cannot read/);
  });
});
