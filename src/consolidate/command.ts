import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { laneFile } from "../lib/config.ts";
import { validateLaneResult, validateManifest } from "../lib/schema.ts";
import type { Candidate } from "../lib/types.ts";
import { parseDiffHunks } from "../prepare/diff.ts";
import { consolidate, type LaneOutcome } from "./index.ts";

const USAGE = "usage: consolidate --run <dir> --tree <dir> [--raw <dir>] [--static <file>] --out <file>";

export async function consolidateCommand(args: string[]): Promise<number> {
  const flags = parseFlags(args[0] === "consolidate" ? args.slice(1) : args);
  if ("help" in flags) {
    console.log(USAGE);
    return 0;
  }
  if ("error" in flags) {
    console.error(flags.error);
    console.error(USAGE);
    return 2;
  }

  const runDir = resolve(flags.run);
  const treeDir = resolve(flags.tree);
  const rawDir = resolve(flags.raw ?? join(runDir, "raw"));
  const outPath = resolve(flags.out);

  const manRaw = await readJson(join(runDir, "manifest.json"));
  if (manRaw == null) {
    console.error(`cannot read ${join(runDir, "manifest.json")}`);
    return 1;
  }
  const man = await validateManifest(manRaw);
  if (!man.ok) {
    console.error(`invalid manifest:\n  ${man.errors.join("\n  ")}`);
    return 1;
  }

  const patchFile = Bun.file(join(runDir, "diff.patch"));
  if (!(await patchFile.exists())) {
    console.error(`cannot read ${join(runDir, "diff.patch")}`);
    return 1;
  }
  const hunks = parseDiffHunks(await patchFile.text());

  const laneResults = new Map<string, LaneOutcome>();
  for (const ml of man.value.lanes) {
    if (ml.status === "skipped") continue;
    const loaded = await loadLaneResult(rawDir, ml.id);
    if (loaded) laneResults.set(ml.id, loaded);
  }

  let staticCandidates: Candidate[] = [];
  if (flags.static) {
    const raw = await readJson(resolve(flags.static));
    const list = Array.isArray(raw) ? raw : (raw as { candidates?: unknown } | null)?.candidates;
    if (!Array.isArray(list)) {
      console.error(`--static must be static output ({candidates: [...]}) or a JSON array of candidates`);
      return 1;
    }
    staticCandidates = list as Candidate[];
  }

  const report = await consolidate({
    jobId: man.value.job_id,
    headSha: man.value.head_sha,
    manifest: man.value,
    laneResults,
    staticCandidates,
    readHeadFile: rel => readHeadFile(treeDir, rel),
    hunks,
  });
  await Bun.write(outPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(outPath);
  return 0;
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

async function readHeadFile(treeDir: string, rel: string): Promise<string | null> {
  if (rel.length === 0 || rel.includes("\0")) return null;
  const candidate = join(treeDir, rel);
  const relTo = relative(treeDir, candidate);
  if (relTo === ".." || relTo.startsWith(`..${sep}`) || isAbsolute(relTo)) return null;
  const f = Bun.file(candidate);
  if (!(await f.exists())) return null;
  return f.text();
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

function parseFlags(
  args: string[],
): { run: string; tree: string; out: string; raw?: string; static?: string } | { error: string } | { help: true } {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const k = args[i]!;
    if (k === "-h" || k === "--help") return { help: true };
    if (!k.startsWith("--")) return { error: `unexpected argument: ${k}` };
    const key = k.slice(2);
    const v = args[++i];
    if (v == null || v.startsWith("--")) return { error: `missing value for --${key}` };
    flags[key] = v;
  }
  if (!flags.run || !flags.tree || !flags.out) return { error: "missing --run, --tree, or --out" };
  return {
    run: flags.run,
    tree: flags.tree,
    out: flags.out,
    ...(flags.raw ? { raw: flags.raw } : {}),
    ...(flags.static ? { static: flags.static } : {}),
  };
}

