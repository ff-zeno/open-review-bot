import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { OrchestratorInput, OrchestratorItem } from "../orchestrate/types.ts";
import { applyChecklistLanes, compactNeedsOrchestrator, identityDecision, materializeChecklistPrompt, NOTHING_TO_REVIEW } from "./shape.ts";
import type { BuildPacketsResult, ClusterPayload } from "./types.ts";

function item(id: string, severities: string[]): OrchestratorItem {
  return {
    id, file: "a.go", line: 3, category: "correctness", in_diff: true, evidence_check: "ok",
    agreement_count: 1, root_cause: "rc", problem: "nil deref", evidence: "x", fix: "check nil",
    members: severities.map((severity, i) => ({
      id: `${id}-${i}`, lane: "checklist", origin: "m", severity, confidence: "high", title: `t-${id}`, verdict: "upheld",
    })),
    verdicts: { upheld: severities.length, refuted: 0, inconclusive: 0, not_run: 0 },
  };
}

function input(items: OrchestratorItem[], refutedIds: string[] = []): OrchestratorInput {
  return {
    job_id: "j", head_sha: "h", lanes: [], items, static_sources: [],
    refuted: refutedIds.map(id => ({ id, file: "a.go", line: 1, title: "x", refutation: "no" })),
  };
}

describe("compactNeedsOrchestrator", () => {
  test("a surviving HIGH or CRITICAL member escalates to the orchestrator", () => {
    expect(compactNeedsOrchestrator(input([item("M1", ["LOW", "HIGH"])]))).toBe(true);
    expect(compactNeedsOrchestrator(input([item("M1", ["CRITICAL"])]))).toBe(true);
  });

  test("only MEDIUM/LOW survivors skip the orchestrator", () => {
    expect(compactNeedsOrchestrator(input([item("M1", ["MEDIUM"]), item("M2", ["LOW"])]))).toBe(false);
  });

  test("refuted P1 groups never escalate", () => {
    expect(compactNeedsOrchestrator(input([item("M2", ["LOW"])], ["M1"]))).toBe(false);
    expect(compactNeedsOrchestrator(input([]))).toBe(false);
  });
});

describe("identityDecision", () => {
  test("keeps every surviving item once at its severity priority and leaves refuted to assembly", () => {
    const d = identityDecision(input([item("M1", ["MEDIUM"]), item("M2", ["LOW"])], ["M3"]), "compact");
    expect(d.keep.map(k => [k.item, k.priority, k.title])).toEqual([["M1", "P2", "t-M1"], ["M2", "P3", "t-M2"]]);
    expect(d.reject).toEqual([]);
    expect(d.walkthrough).toHaveLength(1);
  });

  test("no surviving item yields the nothing-to-review note", () => {
    expect(identityDecision(input([], ["M1"]), "skip").walkthrough).toEqual([NOTHING_TO_REVIEW]);
  });
});

function emptyCluster(over: Partial<ClusterPayload> & Pick<ClusterPayload, "id" | "files" | "lanes">): ClusterPayload {
  return {
    tags: [],
    tokens: 1,
    compressed: { files: [], dropped: [], total_tokens: 1 },
    relmap: {},
    hints: [],
    ...over,
  };
}

describe("applyChecklistLanes", () => {
  test("each cluster keeps only eligible triage lanes and the prompt lists coverage", async () => {
    const built: BuildPacketsResult = {
      packets: [{
        id: "p0",
        tokens: 1,
        lanes: ["correctness", "other-code", "hygiene"],
        clusters: [
          emptyCluster({ id: "src~go", files: ["src/a.go"], lanes: ["correctness", "hygiene"], eligible: ["correctness", "hygiene"] }),
          emptyCluster({ id: "src~py", files: ["src/x.py"], lanes: ["other-code"], eligible: ["other-code"] }),
        ],
      }],
      passes: [],
      plan: { clusters: [] },
    };
    applyChecklistLanes(built, ["correctness", "other-code", "hygiene", "docs-kb"]);
    expect(built.packets[0]!.clusters[0]!.lanes).toEqual(["correctness", "hygiene"]);
    expect(built.packets[0]!.clusters[1]!.lanes).toEqual(["other-code"]);
    expect(built.packets[0]!.lanes).toEqual(["correctness", "other-code", "hygiene"]);
    expect(built.passes).toEqual([{ packet_id: "p0", lane: "checklist", cluster_ids: ["src~go", "src~py"] }]);
    const dest = await mkdtemp(join(tmpdir(), "checklist-"));
    await materializeChecklistPrompt(
      resolve(import.meta.dir, "../.."),
      dest,
      { name: "acme/example-service", pack: "go" },
      ["correctness", "other-code", "hygiene", "docs-kb"],
      built.packets,
    );
    const md = await Bun.file(join(dest, "checklist.md")).text();
    expect(md).toContain("Clusters: src~go.");
    expect(md).toContain("Clusters: src~py.");
    expect(md).toContain("## Checklist");
    expect(md).not.toContain("docs-kb");
  });
});

