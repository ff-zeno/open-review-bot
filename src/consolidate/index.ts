import type {
  Candidate,
  ConsolidatedReport,
  DiffHunks,
  LaneResult,
  Manifest,
} from "../lib/types.ts";
import { fromLaneResult } from "./candidates.ts";
import { checkEvidence } from "./evidence.ts";
import { groupCandidates, type LocatedCandidate } from "./group.ts";

export type LaneOutcome = LaneResult | { error: string };

export async function consolidate(opts: {
  jobId: string;
  headSha: string;
  manifest: Manifest;
  laneResults: Map<string, LaneOutcome>;
  staticCandidates: Candidate[];
  readHeadFile: (path: string) => Promise<string | null>;
  hunks: DiffHunks;
}): Promise<ConsolidatedReport> {
  const candidates: Candidate[] = [];
  const lanes: ConsolidatedReport["lanes"] = [];

  for (const ml of opts.manifest.lanes) {
    if (ml.status === "skipped") {
      lanes.push({
        id: ml.id,
        model: ml.model ?? null,
        status: "skipped",
        findings: 0,
        ...(ml.skip_reason ? { reason: ml.skip_reason } : {}),
      });
      continue;
    }
    const res = opts.laneResults.get(ml.id);
    if (res == null) {
      lanes.push({ id: ml.id, model: ml.model ?? null, status: "failed", findings: 0, reason: "no result" });
      continue;
    }
    if (!("findings" in res)) {
      lanes.push({ id: ml.id, model: ml.model ?? null, status: "failed", findings: 0, reason: res.error });
      continue;
    }
    const cs = fromLaneResult(res, ml.id);
    candidates.push(...cs);
    lanes.push({ id: ml.id, model: res.model, status: "completed", findings: cs.length });
  }
  candidates.push(...opts.staticCandidates);

  const files = new Map<string, Promise<string | null>>();
  const located: LocatedCandidate[] = [];
  for (const c of candidates) {
    let textP = files.get(c.file);
    if (!textP) {
      textP = opts.readHeadFile(c.file);
      files.set(c.file, textP);
    }
    const ev = checkEvidence(c, await textP);
    located.push({ candidate: c, evidence: ev.check, line: ev.line });
  }

  return {
    schema_version: 1,
    job_id: opts.jobId,
    head_sha: opts.headSha,
    candidates,
    groups: groupCandidates(located, opts.hunks),
    lanes,
  };
}

export { fromLaneResult, candidateId } from "./candidates.ts";
export { checkEvidence } from "./evidence.ts";
export { groupCandidates, type LocatedCandidate } from "./group.ts";
