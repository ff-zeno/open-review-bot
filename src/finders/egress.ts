import type { StageRouting } from "../lib/types.ts";
import { matchesAny, normalizeRepoPath } from "../prepare/match.ts";
import { isLocalPacketId } from "./packets.ts";
import type { BuildPacketsResult, EnsembleKind, FinderPass, Packet } from "./types.ts";
import { DEFAULT_FRONTIER_PACKET_CAP } from "./types.ts";

export type FinderEgressSet = "models" | "extra_models";

export type FinderJob = {
  pass: FinderPass;
  packet: Packet;
  pick: StageRouting["finders"]["models"][number];
  slug: string;
  set: FinderEgressSet;
  reason: string;
};

const LARGE_EXTRA_LANES: Record<string, true> = { correctness: true, security: true };

/**
 * Model-major jobs for the finder ensemble. Standard: every packet on `models` and `extra_models`.
 * Large: DeepSeek+GLM on every lane; Haiku (extra_models) on correctness and security only.
 */
export function planFinderJobs(opts: {
  packets: Packet[];
  passes: FinderPass[];
  stages: Pick<StageRouting["finders"], "models" | "extra_models">;
  ensemble?: EnsembleKind;
}): FinderJob[] {
  const packetById = new Map(opts.packets.map(p => [p.id, p]));
  const jobs: FinderJob[] = [];
  const large = opts.ensemble === "large";
  for (let i = 0; i < opts.stages.models.length; i++) {
    const pick = opts.stages.models[i]!;
    for (const pass of opts.passes) {
      const packet = packetById.get(pass.packet_id);
      if (!packet) throw new Error(`missing packet ${pass.packet_id}`);
      jobs.push({ pass, packet, pick, slug: `bulk-${i}`, set: "models", reason: "models" });
    }
  }
  for (let i = 0; i < opts.stages.extra_models.length; i++) {
    const pick = opts.stages.extra_models[i]!;
    for (const pass of opts.passes) {
      if (large && !LARGE_EXTRA_LANES[pass.lane]) continue;
      const packet = packetById.get(pass.packet_id);
      if (!packet) throw new Error(`missing packet ${pass.packet_id}`);
      jobs.push({ pass, packet, pick, slug: `extra-${i}`, set: "extra_models", reason: "extra_models" });
    }
  }
  return jobs;
}

function packetScore(packet: Packet, sensitive: readonly string[], critical: ReadonlySet<string>): number {
  let sensitiveHits = 0;
  let criticalHits = 0;
  for (const c of packet.clusters) {
    if (critical.has(c.id)) criticalHits++;
    for (const f of c.files) if (sensitive.length > 0 && matchesAny(normalizeRepoPath(f), sensitive)) sensitiveHits++;
  }
  return sensitiveHits * 1_000 + criticalHits * 100 + packet.tokens;
}

/** Frontier passes: critical clusters only, capped to N packets (sensitive paths first) on every ensemble. */
export function planFrontierPasses(opts: {
  built: BuildPacketsResult;
  ensemble?: EnsembleKind;
  isRelease?: boolean;
  cap?: number;
  sensitivePaths?: readonly string[];
}): FinderPass[] {
  const critical = new Set(opts.built.plan.clusters.filter(c => c.critical_finder).map(c => c.id));
  let passes = opts.built.passes.filter(pass => !isLocalPacketId(pass.packet_id) && pass.cluster_ids.some(id => critical.has(id)));
  if (opts.isRelease) passes = passes.filter(pass => pass.lane !== "runtime");
  const cap = opts.cap ?? DEFAULT_FRONTIER_PACKET_CAP;
  const byId = new Map(opts.built.packets.map(p => [p.id, p]));
  const empty: Packet = { id: "", clusters: [], tokens: 0, lanes: [] };
  const scored = [...new Set(passes.map(p => p.packet_id))]
    .map(id => ({ id, score: packetScore(byId.get(id) ?? empty, opts.sensitivePaths ?? [], critical) }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const keep = new Set(scored.slice(0, cap).map(s => s.id));
  return passes.filter(p => keep.has(p.packet_id));
}
