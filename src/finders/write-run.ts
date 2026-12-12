import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { laneTaskAgent } from "../lib/lane-agent.ts";
import type { LaneResult, Manifest, ManifestLane, Thinking } from "../lib/types.ts";
import type { FinderEgressSet } from "./egress.ts";
import type { FinderPass } from "./types.ts";

export interface PassRecord {
  pass: FinderPass;
  result: LaneResult;
  model: string;
  thinking: string | null;
  ms: number;
  error?: string;
  dropped?: number;
  clipped?: number;
  /** Which finder model set ran this pass, and why that set was chosen. */
  egress?: { set: FinderEgressSet; reason: string };
}

const THINKING: Record<string, Thinking> = {
  off: "off",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

export function assignLaneIds(passes: FinderPass[]): string[] {
  const count: Record<string, number> = {};
  return passes.map(p => {
    const n = (count[p.lane] ?? 0) + 1;
    count[p.lane] = n;
    return n === 1 ? p.lane : `${p.lane}#${n}`;
  });
}

export function rawStem(id: string): string {
  return id.replace("#", "-");
}


export interface RunDirMeta {
  job_id: string;
  repo: string;
  /** Null for a pre-PR review. */
  pr: number | null;
  head_sha: string;
  base_sha: string;
  base_ref: string;
  max_inline?: number;
}

export async function writeRunDir(opts: {
  outDir: string;
  diff: string;
  meta: RunDirMeta;
  records: PassRecord[];
  pack?: string;
}): Promise<{ manifest: Manifest; rawDir: string }> {
  const dest = opts.outDir;
  const rawDir = join(dest, "raw");
  await mkdir(rawDir, { recursive: true });
  await Bun.write(join(dest, "diff.patch"), opts.diff);

  const ids = assignLaneIds(opts.records.map(r => r.pass));
  const lanes: ManifestLane[] = [];
  for (let i = 0; i < opts.records.length; i++) {
    const rec = opts.records[i]!;
    const id = ids[i]!;
    const result: LaneResult = rec.error
      ? { lane: id, model: rec.model, approve: true, findings: [] }
      : { ...rec.result, lane: id, model: rec.model };
    const raw = {
      lane_id: id,
      agent: `finder--${rec.model.replaceAll("/", "--")}`,
      resolved_model: rec.model,
      result,
      ...(rec.error ? { error: rec.error } : {}),
      ...(rec.egress ? { egress: rec.egress } : {}),
      wall_ms: rec.ms,
      dropped: rec.dropped ?? 0,
      clipped: rec.clipped ?? 0,
    };
    await Bun.write(join(rawDir, `${rawStem(id)}.json`), `${JSON.stringify(raw, null, 2)}\n`);
    const thinking = rec.thinking ? THINKING[rec.thinking] : undefined;
    const lane: ManifestLane = {
      id,
      lane: rec.pass.lane,
      status: "run",
      agent: "lane-trusted",
      model: rec.model.includes("/") ? rec.model : `finder/${rec.model}`,
      task_agent: laneTaskAgent(rec.model, rec.thinking),
      task: `packs/${opts.pack ?? "go"}/finder/${rec.pass.lane}.md`,
      packet: `packets/${rawStem(id)}.md`,
      output_schema: "schemas/findings.schema.json",
      redacted: false,
      matched_files: rec.pass.cluster_ids,
    };
    if (thinking) lane.thinking = thinking;
    lanes.push(lane);
  }

  const manifest: Manifest = {
    schema_version: 1,
    job_id: opts.meta.job_id,
    repo: opts.meta.repo,
    pr: opts.meta.pr,
    head_sha: opts.meta.head_sha,
    base_sha: opts.meta.base_sha,
    base_ref: opts.meta.base_ref,
    created_at: new Date().toISOString(),
    max_inline: opts.meta.max_inline ?? 15,
    lanes,
  };
  await Bun.write(join(dest, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifest, rawDir };
}
