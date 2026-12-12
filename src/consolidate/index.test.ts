import { describe, expect, test } from "bun:test";
import type { LaneFinding, LaneResult, Manifest, ManifestLane } from "../lib/types.ts";
import { candidateId } from "./candidates.ts";
import { consolidate } from "./index.ts";

const HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BASE = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function runLane(id: string, model = "m"): ManifestLane {
  return {
    id,
    lane: id.split("#")[0]!,
    status: "run",
    agent: "lane-trusted",
    model,
  };
}

function skippedLane(id: string, reason = "no matching changed files"): ManifestLane {
  return { id, lane: id.split("#")[0]!, status: "skipped", skip_reason: reason };
}

function manifest(lanes: ManifestLane[]): Manifest {
  return {
    schema_version: 1,
    job_id: "job-1",
    repo: "o/r",
    pr: 1,
    head_sha: HEAD,
    base_sha: BASE,
    base_ref: "main",
    created_at: "2026-01-01T00:00:00.000Z",
    max_inline: 15,
    lanes,
  };
}

function finding(over: Partial<LaneFinding> = {}): LaneFinding {
  return {
    severity: "MEDIUM",
    category: "correctness",
    confidence: "high",
    file: "pkg/a.go",
    line: 10,
    title: "t",
    problem: "p",
    evidence: "quoted",
    fix: "f",
    agent_prompt: "a",
    ...over,
  };
}

function result(lane: string, findings: LaneFinding[], model = "m"): LaneResult {
  return { lane, model, approve: findings.length === 0, findings };
}

describe("consolidate lanes accounting", () => {
  test("lists every manifest lane; missing results fail with no result", async () => {
    const files: Record<string, string> = { "pkg/a.go": "package a\nquoted\n" };
    const report = await consolidate({
      jobId: "job-1",
      headSha: HEAD,
      manifest: manifest([
        runLane("correctness", "m1"),
        runLane("correctness#2", "m2"),
        runLane("runtime", "m3"),
        skippedLane("docs-kb"),
      ]),
      laneResults: new Map<string, LaneResult | { error: string }>([
        ["correctness", result("correctness", [finding({ title: "A" }), finding({ title: "B", line: 11 })], "m1")],
        ["runtime", { error: "timeout" }],
      ]),
      staticCandidates: [],
      readHeadFile: async path => files[path] ?? null,
      hunks: { "pkg/a.go": [[8, 12]] },
    });

    expect(report.lanes).toEqual([
      { id: "correctness", model: "m1", status: "completed", findings: 2 },
      { id: "correctness#2", model: "m2", status: "failed", findings: 0, reason: "no result" },
      { id: "runtime", model: "m3", status: "failed", findings: 0, reason: "timeout" },
      { id: "docs-kb", model: null, status: "skipped", findings: 0, reason: "no matching changed files" },
    ]);
    expect(report.candidates).toHaveLength(2);
    expect(report.candidates[0]!.id).toBe(candidateId("lane", "m1", "pkg/a.go", 10, "A"));
    expect(report.groups.every(g => g.members.length > 0)).toBe(true);
    expect(report.groups.flatMap(g => g.members).length).toBe(2);
  });

  test("appends static candidates and never drops them", async () => {
    const staticCand = {
      ...finding({ title: "static hit", file: "pkg/b.go", line: 3, evidence: "dead" }),
      id: "staticstatic1",
      source: "static" as const,
      lane: "static",
      origin: "opengrep:rule.1",
    };
    const report = await consolidate({
      jobId: "job-1",
      headSha: HEAD,
      manifest: manifest([runLane("hygiene")]),
      laneResults: new Map([["hygiene", result("hygiene", [])]]),
      staticCandidates: [staticCand],
      readHeadFile: async path => (path === "pkg/b.go" ? "a\nb\ndead\n" : null),
      hunks: {},
    });
    expect(report.lanes).toEqual([{ id: "hygiene", model: "m", status: "completed", findings: 0 }]);
    expect(report.candidates).toEqual([staticCand]);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]!.members).toEqual(["staticstatic1"]);
    expect(report.groups[0]!.evidence).toBe("ok");
  });

  test("schema_version is 1; skipped without a reason omits reason; missing head is failed evidence", async () => {
    const skipped: ManifestLane = { id: "docs-kb", lane: "docs-kb", status: "skipped" };
    const report = await consolidate({
      jobId: "job-1",
      headSha: HEAD,
      manifest: manifest([runLane("hygiene"), skipped]),
      laneResults: new Map([
        ["hygiene", result("hygiene", [finding({ title: "gone", file: "missing.go", evidence: "quoted" })])],
      ]),
      staticCandidates: [],
      readHeadFile: async () => null,
      hunks: {},
    });
    expect(report.schema_version).toBe(1);
    expect(report.job_id).toBe("job-1");
    expect(report.head_sha).toBe(HEAD);
    expect(report.lanes[1]).toEqual({ id: "docs-kb", model: null, status: "skipped", findings: 0 });
    expect(report.groups[0]!.evidence).toBe("failed");
  });
});
