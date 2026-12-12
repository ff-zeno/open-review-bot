import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { ManifestLane } from "../lib/types.ts";
import { QueueStore } from "../queue/store.ts";
import { collectSessionUsage, ingestSessionUsage } from "./usage.ts";

function writeJsonl(path: string, rows: unknown[]): void {
  writeFileSync(path, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
}

function usage(input: number, output: number, cacheRead: number, cacheWrite: number, total: number | null) {
  const u: Record<string, unknown> = { input, output, cacheRead, cacheWrite, totalTokens: input + output };
  if (total != null) u.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total };
  return u;
}

const lanes: ManifestLane[] = [
  {
    id: "security",
    lane: "security",
    status: "run",
    agent: "lane-trusted",
    model: "anthropic-credits/claude-opus-5-5",
    thinking: "high",
  },
  { id: "hygiene", lane: "hygiene", status: "skipped", skip_reason: "no matching changed files" },
];

describe("collectSessionUsage", () => {
  test("sums coordinator and lane tokens from a synthetic OMP session tree", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flux-review-usage-"));
    const stem = "2026-01-01T00-00-00-000Z_coord-1";
    writeJsonl(join(dir, `${stem}.jsonl`), [
      { type: "session", version: 3, id: "coord-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/work" },
      {
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-01-01T00:00:01.000Z",
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          provider: "anthropic",
          content: [
            {
              type: "toolCall",
              id: "t1",
              name: "task",
              arguments: {
                i: "spawn",
                context: "review",
                tasks: [
                  {
                    name: "security",
                    agent: "lane-trusted",
                    model: "anthropic-credits/claude-opus-5-5:high",
                    task: "review security",
                    solutionSpace: "fixed",
                  },
                ],
              },
            },
          ],
          usage: usage(100, 20, 10, 5, 0.3),
        },
      },
    ]);
    mkdirSync(join(dir, stem));
    writeJsonl(join(dir, stem, "security.jsonl"), [
      {
        type: "session",
        version: 3,
        id: "sub-1",
        timestamp: "2026-01-01T00:00:02.000Z",
        cwd: "/work",
        parentSession: "coord-1",
      },
      {
        type: "session_init",
        id: "si",
        parentId: null,
        timestamp: "2026-01-01T00:00:02.000Z",
        agent: "lane-trusted",
        resolvedModel: "anthropic-credits/claude-opus-5-5",
      },
      {
        type: "message",
        id: "m2",
        parentId: "si",
        timestamp: "2026-01-01T00:01:02.000Z",
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "done" }],
          usage: usage(50, 10, 0, 0, 0.05),
        },
      },
      {
        type: "model_usage",
        id: "mu",
        parentId: "m2",
        timestamp: "2026-01-01T00:01:03.000Z",
        purpose: "title",
        model: "claude-opus-5-5",
        usage: usage(4, 2, 0, 0, 0.01),
      },
    ]);

    const got = await collectSessionUsage(dir, lanes);
    expect(got.coordinator).toEqual({ input_tokens: 100, output_tokens: 20, cache_tokens: 15, cost_usd: 0.3 });
    expect(got.lanes).toHaveLength(1);
    expect(got.lanes[0]?.lane_id).toBe("security");
    expect(got.lanes[0]?.usage.input_tokens).toBe(54);
    expect(got.lanes[0]?.usage.output_tokens).toBe(12);
    expect(got.lanes[0]?.usage.cache_tokens).toBe(0);
    expect(got.lanes[0]?.usage.cost_usd).toBeCloseTo(0.06);
    expect(got.unmapped).toEqual([]);

    const q = new QueueStore(":memory:", 2);
    const { job } = q.enqueue({ repo: "acme/app", pr: 1, head_sha: "abcabcabcabc", base_ref: "develop" });
    ingestSessionUsage(q, job.id, got);
    const cu = q.db.query(`SELECT * FROM coordinator_usage WHERE job_id = ?`).get(job.id) as {
      input_tokens: number;
      cost_usd: number;
    };
    expect(cu.input_tokens).toBe(100);
    expect(cu.cost_usd).toBe(0.3);
    const lr = q.db.query(`SELECT * FROM lane_runs WHERE job_id = ?`).get(job.id) as {
      lane_id: string;
      input_tokens: number;
      cost_usd: number;
    };
    expect(lr.lane_id).toBe("security");
    expect(lr.input_tokens).toBe(54);
  });

  test("spend of subagents that map to no lane still counts toward the monthly budget", () => {
    const q = new QueueStore(":memory:", 2, () => new Date("2026-03-05T00:00:00.000Z"));
    const { job } = q.enqueue({ repo: "acme/app", pr: 1, head_sha: "abcabcabcabc", base_ref: "develop" });
    const u = (cost: number) => ({ input_tokens: 10, output_tokens: 1, cache_tokens: 0, cost_usd: cost });
    ingestSessionUsage(q, job.id, {
      coordinator: u(1),
      lanes: [{ name: "Security", agent: "lane-trusted", model: "m", lane_id: "security", usage: u(2), latency_ms: 5 }],
      unmapped: [{ name: "Verifier", agent: "lane-trusted", model: "m", lane_id: null, usage: u(4), latency_ms: 5 }],
    });
    expect(q.monthSpendUsd(new Date("2026-03-20T00:00:00.000Z"))).toBeCloseTo(7);
  });

  test("leaves cost null when OMP recorded no cost", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flux-review-usage-"));
    writeJsonl(join(dir, "coord.jsonl"), [
      { type: "session", version: 3, id: "c", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/w" },
      {
        type: "message",
        id: "m",
        parentId: null,
        timestamp: "2026-01-01T00:00:01.000Z",
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "hi" }],
          usage: usage(8, 2, 1, 0, null),
        },
      },
    ]);
    const got = await collectSessionUsage(dir, lanes);
    expect(got.coordinator).toEqual({ input_tokens: 8, output_tokens: 2, cache_tokens: 1, cost_usd: null });
  });

  test("maps a CamelCase session stem to a hyphenated lane id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flux-review-usage-"));
    const stem = "2026-01-01T00-00-00-000Z_c";
    writeJsonl(join(dir, `${stem}.jsonl`), [
      { type: "session", version: 3, id: "c", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/w" },
    ]);
    mkdirSync(join(dir, stem));
    writeJsonl(join(dir, stem, "SqlData.jsonl"), [
      {
        type: "session",
        version: 3,
        id: "s",
        timestamp: "2026-01-01T00:00:02.000Z",
        cwd: "/w",
        parentSession: "c",
      },
      {
        type: "message",
        id: "m",
        parentId: null,
        timestamp: "2026-01-01T00:00:03.000Z",
        message: { role: "assistant", content: [], usage: usage(1, 1, 0, 0, null) },
      },
    ]);
    const got = await collectSessionUsage(dir, [
      { id: "sql-data", lane: "sql-data", status: "run", agent: "lane-trusted", model: "anthropic-credits/claude-opus-5-5" },
    ]);
    expect(got.lanes[0]?.lane_id).toBe("sql-data");
  });
});
