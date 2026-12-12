import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import type { Priority, RepoConfig } from "../lib/types.ts";
import type { OrchestratorDecision, OrchestratorInput, OrchestratorItem } from "../orchestrate/types.ts";
import { loadLaneMetadata, renderFinderPrompt } from "../packs/index.ts";
import type { BuildPacketsResult, FinderPass, Packet } from "./types.ts";

/** Lane name of the single unified finder pass used by compact and skip shapes. */
export const CHECKLIST_LANE = "checklist";
/** One checklist pass per packet covering every cluster; light shapes build a single packet, so one pass per model. */
export function checklistPasses(built: BuildPacketsResult): FinderPass[] {
  return built.packets.map(p => ({ packet_id: p.id, lane: CHECKLIST_LANE, cluster_ids: p.clusters.map(c => c.id) }));
}

/** Compact/skip: each cluster keeps only triage lanes it is eligible for. */
export function applyChecklistLanes(built: BuildPacketsResult, triageLanes: readonly string[]): void {
  for (const packet of built.packets) {
    for (const cluster of packet.clusters) {
      const eligible = new Set(cluster.eligible ?? cluster.lanes);
      cluster.lanes = triageLanes.filter(l => eligible.has(l));
    }
    const kept = new Set<string>();
    for (const c of packet.clusters) for (const l of c.lanes) kept.add(l);
    packet.lanes = triageLanes.filter(l => kept.has(l));
  }
  const any = built.packets.some(p => p.clusters.some(c => c.lanes.length > 0));
  built.passes = triageLanes.length === 0 || !any ? [] : checklistPasses(built);
}

/**
 * Writes `checklist.md`: a one-line summary per selected lane (the triage predicates' checks and
 * relevant_when), then each lane's detailed finder prompt. Findings keep their source lane as a
 * `[lane]` title prefix because the pass itself reports under the checklist lane.
 */
export async function materializeChecklistPrompt(
  root: string,
  dest: string,
  repo: Pick<RepoConfig, "name" | "pack">,
  lanes: readonly string[],
  packets?: Packet[],
): Promise<void> {
  await mkdir(dest, { recursive: true });
  const metadata = await loadLaneMetadata(root, repo);
  const covered = lanes.filter(lane => !packets || packets.some(p => p.clusters.some(c => c.lanes.includes(lane))));
  const summary = covered.map(lane => {
    const meta = metadata.find(m => m.lane === lane);
    const ids = packets?.flatMap(p => p.clusters.filter(c => c.lanes.includes(lane)).map(c => c.id)) ?? [];
    const cover = ids.length > 0 ? ` Clusters: ${ids.join(", ")}.` : "";
    return meta ? `- ${lane} — checks: ${meta.checks} Relevant when: ${meta.relevant_when}${cover}` : `- ${lane}${cover}`;
  });
  const parts = [
    `# Unified review checklist\n\nReview the packet once against every lane below. Report all findings together with lane "${CHECKLIST_LANE}", and start each finding title with its source lane in brackets, e.g. "[${covered[0] ?? lanes[0] ?? "correctness"}] …".\n\n${summary.join("\n")}`,
  ];
  for (let i = 0; i < covered.length; i++) {
    parts.push(`## Checklist ${i + 1}: ${covered[i]}\n\n${(await renderFinderPrompt(root, repo, covered[i]!)).trim()}`);
  }
  await Bun.write(join(dest, `${CHECKLIST_LANE}.md`), `${parts.join("\n\n")}\n`);
}

const SEVERITY_PRIORITY: Record<string, Priority> = { CRITICAL: "P1", HIGH: "P1", MEDIUM: "P2" };
const RANK: Record<Priority, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

/** Highest priority among members, matching assembleReview's severity mapping. */
export function itemPriority(item: OrchestratorItem): Priority {
  let best: Priority = "P3";
  for (const m of item.members) {
    const p = SEVERITY_PRIORITY[m.severity] ?? "P3";
    if (RANK[p] < RANK[best]) best = p;
  }
  return best;
}

/** Compact runs call the orchestrator only when a P0/P1 item survives verification (refuted groups are not items). */
export function compactNeedsOrchestrator(input: OrchestratorInput): boolean {
  return input.items.some(i => RANK[itemPriority(i)] <= RANK.P1);
}

export const NOTHING_TO_REVIEW = "Nothing to review: triage found no reviewable change and no finding survived.";

/** Deterministic decision: keep every surviving item as merged; refuted groups stay rejected by assembly. */
export function identityDecision(input: OrchestratorInput, shape: string): OrchestratorDecision {
  const keep = input.items.map(item => {
    const title = item.members[0]?.title || item.root_cause || item.problem;
    const where = item.line == null ? item.file : `${item.file}:${item.line}`;
    return {
      item: item.id,
      priority: itemPriority(item),
      category: item.category,
      title,
      body: item.problem,
      fix: item.fix,
      agent_prompt: `In ${where}: ${item.problem}${item.fix ? ` Fix: ${item.fix}` : ""}`,
    };
  });
  const walkthrough = keep.length === 0
    ? [NOTHING_TO_REVIEW]
    : [`${shape} review: ${keep.length} finding(s) kept as merged without orchestration (no P0/P1 survived verification).`];
  return { walkthrough, keep, reject: [] };
}
