import { join } from "node:path";
import type { LaneOutcome } from "../consolidate/index.ts";
import { laneFile } from "../lib/config.ts";
import { validateLaneResult, validateManifest } from "../lib/schema.ts";
import type { Manifest } from "../lib/types.ts";

export async function loadFinderRun(fromDir: string): Promise<{
  manifest: Manifest;
  laneResults: Map<string, LaneOutcome>;
}> {
  const manRaw = await readJson(join(fromDir, "manifest.json"));
  if (manRaw == null) throw new Error(`finders-from: cannot read ${join(fromDir, "manifest.json")}`);
  const man = await validateManifest(manRaw);
  if (!man.ok) throw new Error(`finders-from manifest invalid: ${man.errors.join("; ")}`);
  const rawDir = join(fromDir, "raw");
  const laneResults = new Map<string, LaneOutcome>();
  for (const ml of man.value.lanes) {
    if (ml.status === "skipped" || ml.id === "static") continue;
    const loaded = await loadLaneResult(rawDir, ml.id);
    if (loaded) laneResults.set(ml.id, loaded);
  }
  return { manifest: man.value, laneResults };
}

async function loadLaneResult(rawDir: string, id: string): Promise<LaneOutcome | null> {
  const stems = [id.replace("#", "-"), laneFile(id), id];
  const seen: Record<string, true> = {};
  for (const stem of stems) {
    if (seen[stem]) continue;
    seen[stem] = true;
    const path = join(rawDir, `${stem}.json`);
    const f = Bun.file(path);
    if (!(await f.exists())) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(await f.text());
    } catch {
      return { error: "invalid_output" };
    }
    if (raw && typeof raw === "object" && "error" in raw) {
      return { error: typeof raw.error === "string" ? raw.error : "invalid_output" };
    }
    const body = unwrapLane(raw);
    if (body && typeof body === "object" && "error" in body) {
      const err = body.error;
      return { error: typeof err === "string" ? err : "invalid_output" };
    }
    const v = await validateLaneResult(body);
    if (!v.ok) return { error: "invalid_output" };
    return v.value;
  }
  return null;
}

function unwrapLane(raw: unknown): unknown {
  if (raw && typeof raw === "object" && "result" in raw) {
    const r = raw.result;
    if (r && typeof r === "object") return r;
  }
  return raw;
}

async function readJson(path: string): Promise<unknown | null> {
  const f = Bun.file(path);
  if (!(await f.exists())) return null;
  try {
    return JSON.parse(await f.text());
  } catch {
    return null;
  }
}
