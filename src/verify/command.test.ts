import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyCommand } from "./command.ts";

async function setup(outputs: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "verify-parse-"));
  await Bun.write(
    join(dir, "batches/manifest.json"),
    JSON.stringify({
      batch_size: 2,
      finding_ids: ["a", "b", "c"],
      batches: [
        { file: "batch-00.json", finding_ids: ["a", "b"] },
        { file: "batch-01.json", finding_ids: ["c"] },
      ],
    }),
  );
  for (const [name, text] of Object.entries(outputs)) await Bun.write(join(dir, "out", name), text);
  return dir;
}

describe("verify parse --batches", () => {
  test("unparseable batch becomes inconclusive for its ids instead of vanishing", async () => {
    const dir = await setup({
      "batch-00.json": "not json at all",
      "batch-01.json": JSON.stringify([{ finding_id: "c", verdict: "upheld", reason: "ok" }]),
    });
    const code = await verifyCommand([
      "parse", "--in", join(dir, "out"), "--out", join(dir, "v.json"), "--batches", join(dir, "batches"),
    ]);
    expect(code).toBe(0);
    const rows = (await Bun.file(join(dir, "v.json")).json()) as { finding_id: string; verdict: string; reason: string }[];
    expect(rows.map(r => [r.finding_id, r.verdict, r.reason])).toEqual([
      ["a", "inconclusive", "unparseable verifier output"],
      ["b", "inconclusive", "unparseable verifier output"],
      ["c", "upheld", "ok"],
    ]);
  });

  test("fills omitted rows and an absent batch from the manifest", async () => {
    const dir = await setup({
      "batch-00.json": JSON.stringify([{ finding_id: "a", verdict: "refuted", reason: "contradicted", counter_evidence: "src/a.ts:12" }]),
    });
    const code = await verifyCommand([
      "parse", "--in", join(dir, "out"), "--out", join(dir, "v.json"), "--batches", join(dir, "batches"),
    ]);
    expect(code).toBe(0);
    expect(await Bun.file(join(dir, "v.json")).json()).toEqual([
      { finding_id: "a", verdict: "refuted", reason: "contradicted", counter_evidence: "src/a.ts:12" },
      { finding_id: "b", verdict: "inconclusive", reason: "unparseable verifier output" },
      { finding_id: "c", verdict: "inconclusive", reason: "unparseable verifier output" },
    ]);
  });

  test("exits non-zero when no input parsed, still writing inconclusive rows", async () => {
    const dir = await setup({ "batch-00.json": "garbage", "batch-01.json": "garbage" });
    const code = await verifyCommand([
      "parse", "--in", join(dir, "out"), "--out", join(dir, "v.json"), "--batches", join(dir, "batches"),
    ]);
    expect(code).toBe(1);
    const rows = (await Bun.file(join(dir, "v.json")).json()) as { verdict: string }[];
    expect(rows).toHaveLength(3);
    expect(rows.every(r => r.verdict === "inconclusive")).toBe(true);
  });

  test("empty verdict arrays do not count as parsed findings", async () => {
    const dir = await setup({ "batch-00.json": "[]", "batch-01.json": "[null]" });
    const code = await verifyCommand([
      "parse", "--in", join(dir, "out"), "--out", join(dir, "v.json"), "--batches", join(dir, "batches"),
    ]);
    expect(code).toBe(1);
    expect(await Bun.file(join(dir, "v.json")).json()).toEqual([
      { finding_id: "a", verdict: "inconclusive", reason: "unparseable verifier output" },
      { finding_id: "b", verdict: "inconclusive", reason: "unparseable verifier output" },
      { finding_id: "c", verdict: "inconclusive", reason: "unparseable verifier output" },
    ]);
  });
});
