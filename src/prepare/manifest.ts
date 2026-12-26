import { laneTaskAgent } from "../lib/lane-agent.ts";
import type { LaneConfig, LaneModel, ManifestLane, RepoConfig } from "../lib/types.ts";
import { matchesAny } from "./match.ts";

export interface RoutedLane {
  id: string;
  lane: string;
  status: "run" | "skipped";
  skip_reason?: string;
  agent?: "lane-trusted";
  model?: string;
  thinking?: LaneModel["thinking"];
  task_agent?: string;
  matched_files: string[];
}

/** Operator-approved cutover: validate.ts accepts findings whose `lanes` include `static`. */
export function staticManifestLane(errors?: readonly string[]): ManifestLane {
  const cleaned = (errors ?? []).map(e => e.trim()).filter(Boolean);
  return {
    id: "static",
    lane: "static",
    status: "skipped",
    skip_reason: cleaned.length > 0
      ? `static checks skipped: ${cleaned.join("; ")}`
      : "deterministic static stage",
  };
}

export function ensureStaticLane(lanes: ManifestLane[], errors?: readonly string[]): ManifestLane[] {
  const lane = staticManifestLane(errors);
  const idx = lanes.findIndex(l => l.id === "static");
  if (idx === -1) return [...lanes, lane];
  if (!errors || errors.length === 0) return lanes;
  return lanes.map((l, i) => (i === idx ? lane : l));
}


export function fileMatchesLane(path: string, lane: LaneConfig): boolean {
  if (!matchesAny(path, lane.triggers)) return false;
  if (lane.exclude && matchesAny(path, lane.exclude)) return false;
  return true;
}

export function routeLanes(
  repo: RepoConfig,
  changedPaths: string[],
  laneModel: LaneModel,
): RoutedLane[] {
  const out: RoutedLane[] = [];
  for (const [name, lane] of Object.entries(repo.lanes)) {
    const matched = changedPaths.filter(p => fileMatchesLane(p, lane));
    if (matched.length === 0) {
      out.push({
        id: name,
        lane: name,
        status: "skipped",
        skip_reason: "no matching changed files",
        matched_files: [],
      });
      continue;
    }
    out.push({
      id: name,
      lane: name,
      status: "run",
      agent: "lane-trusted",
      model: laneModel.model,
      thinking: laneModel.thinking,
      task_agent: laneTaskAgent(laneModel.model, laneModel.thinking),
      matched_files: matched,
    });
  }
  return out;
}
