import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateLaneResult, validateManifest } from "../lib/schema.ts";
import { assignLaneIds, rawStem, writeRunDir } from "./write-run.ts";
import type { FinderPass } from "./types.ts";
import type { PassRecord } from "./write-run.ts";

const pass = (lane: string, packet_id: string): FinderPass => ({
  packet_id,
  lane,
  cluster_ids: ["pkg"],
});

describe("assignLaneIds", () => {
  test("first packet keeps the lane id; later packets get #n", () => {
    expect(assignLaneIds([pass("correctness", "p0"), pass("security", "p0"), pass("correctness", "p1")])).toEqual([
      "correctness",
      "security",
      "correctness#2",
    ]);
    expect(rawStem("correctness#2")).toBe("correctness-2");
  });
});

describe("writeRunDir", () => {
  test("writes bake-off manifest plus raw/<lane>.json that validate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "finders-run-"));
    try {
      const rec = (lane: string, packet: string, title: string): PassRecord => ({
        pass: pass(lane, packet),
        result: {
          lane,
          model: "openrouter/deepseek/deepseek-v4.1-flash",
          approve: false,
          findings: [
            {
              severity: "HIGH",
              category: "correctness",
              confidence: "high",
              file: "pkg/a.go",
              line: 3,
              title,
              problem: "p",
              evidence: "keep",
              fix: "f",
              agent_prompt: "a",
            },
          ],
        },
        model: "openrouter/deepseek/deepseek-v4.1-flash",
        thinking: "low",
        ms: 12,
        dropped: 2,
        clipped: 1,
      });
      const { manifest } = await writeRunDir({
        outDir: dir,
        diff: "diff --git a/pkg/a.go b/pkg/a.go\n",
        meta: {
          job_id: "example-service-1643-340938d23234",
          repo: "acme/example-service",
          pr: 1643,
          head_sha: "340938d23234e453e285a90c723b19e84b95d56e",
          base_sha: "eadcf34ad8ab8f1183288f0d254d0a0b1017689e",
          base_ref: "master",
        },
        records: [rec("correctness", "p0", "one"), rec("correctness", "p1", "two")],
      });
      const man = await validateManifest(manifest);
      expect(man.ok).toBe(true);
      expect(manifest.lanes.map(l => l.id)).toEqual(["correctness", "correctness#2"]);
      const raw = JSON.parse(await Bun.file(join(dir, "raw", "correctness-2.json")).text()) as {
        result: unknown;
        lane_id: string;
        dropped: number;
        clipped: number;
      };
      expect(raw.lane_id).toBe("correctness#2");
      expect(raw.dropped).toBe(2);
      expect(raw.clipped).toBe(1);
      const body = await validateLaneResult(raw.result);
      expect(body.ok).toBe(true);
      expect(await Bun.file(join(dir, "diff.patch")).exists()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
