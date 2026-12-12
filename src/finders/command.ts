import { mkdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { RelatedMap } from "../context/types.ts";
import type { LlmCall } from "../llm/client.ts";
import { ROOT, loadGlobalConfig, loadRepos } from "../lib/config.ts";
import { validateManifest } from "../lib/schema.ts";
import type { Candidate } from "../lib/types.ts";
import type { RoutePlan } from "../route/types.ts";
import { getPack, goPack, materializeFinderPrompts } from "../packs/index.ts";
import { FINDER_LANES } from "./lanes.ts";
import { buildPackets, mulberry32, shufflePacket } from "./packets.ts";
import type { FinderModel } from "./run.ts";
import { acquireRunLock, FINDER_TIMEOUT_S, pool, runPass } from "./run.ts";
import {
  DEFAULT_CLUSTER_BUDGET,
  DEFAULT_PACKET_BUDGET,
  type FinderPass,
  type Packet,
} from "./types.ts";
import { writeRunDir, type PassRecord, type RunDirMeta } from "./write-run.ts";

const USAGE = `usage: finders <command>
  packets --diff <patch> --head-tree <dir> [--static <file>] [--route <json>] [--relmap <json>] [--cluster-budget n] [--packet-budget n] --out <file>
  run --packets <file> --model <id> --pr <n> [--repo owner/name] [--head-sha sha] [--base-sha sha] [--base-ref ref]
      [--thinking level] [--seed n] [--lanes a,b] [--concurrency n] [--timeout s] [--diff <patch>] --out <run-dir>
      Passes already finished in <run-dir>/work are reused, so an interrupted run resumes.
      --timeout is the hard wall per pass attempt (default 600); a failed attempt is retried once.
      --pr and the other manifest fields are checked against the manifest schema before any pass runs.`;

/** Passes in flight per run. Subscription (OAuth) providers share one account's rate limit, so they get less. */
export const DEFAULT_CONCURRENCY = 8;
export const PROVIDER_CONCURRENCY: Record<string, number> = {
  "openai-codex": 4,
  anthropic: 4,
  "xai-oauth": 6,
};

export interface PacketsFile {
  packets: Packet[];
  passes: FinderPass[];
  diff?: string;
}

function parseFlags(args: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) throw new Error(`unexpected argument: ${a}`);
    const eq = a.indexOf("=");
    if (eq >= 0) {
      out.set(a.slice(2, eq), a.slice(eq + 1));
      continue;
    }
    const key = a.slice(2);
    const val = args[++i];
    if (val == null || val.startsWith("--")) throw new Error(`missing value for --${key}`);
    out.set(key, val);
  }
  return out;
}

function abs(p: string): string {
  return isAbsolute(p) ? p : resolve(p);
}

function parseBudget(raw: string): number {
  const m = /^(\d+(?:\.\d+)?)([kKmM])?$/.exec(raw.trim());
  if (!m) throw new Error(`invalid budget: ${raw}`);
  let n = Number(m[1]);
  const suf = m[2]?.toLowerCase();
  if (suf === "k") n *= 1000;
  else if (suf === "m") n *= 1_000_000;
  return Math.floor(n);
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await Bun.file(path).text()) as unknown;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  if (v == null || typeof v !== "object" || Array.isArray(v)) return null;
  return v as Record<string, unknown>;
}

function loadCandidates(raw: unknown): Candidate[] {
  if (Array.isArray(raw)) return raw as Candidate[];
  const o = asRecord(raw);
  if (o && Array.isArray(o.candidates)) return o.candidates as Candidate[];
  throw new Error("--static must be static output ({candidates: [...]}) or a JSON array");
}

function loadPlan(raw: unknown): RoutePlan | undefined {
  const o = asRecord(raw);
  if (!o || !Array.isArray(o.clusters)) return undefined;
  return raw as RoutePlan;
}

function loadPacketsFile(raw: unknown): PacketsFile {
  const o = asRecord(raw);
  if (!o || !Array.isArray(o.packets) || !Array.isArray(o.passes)) {
    throw new Error("--packets must be {packets, passes} from `finders packets`");
  }
  return {
    packets: o.packets as Packet[],
    passes: o.passes as FinderPass[],
    ...(typeof o.diff === "string" ? { diff: o.diff } : {}),
  };
}

async function packetsCmd(args: string[]): Promise<number> {
  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    console.log(USAGE);
    return args.length === 0 ? 2 : 0;
  }
  let flags: Map<string, string>;
  try {
    flags = parseFlags(args);
  } catch (e) {
    console.error(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  const diffPath = flags.get("diff");
  const headTree = flags.get("head-tree");
  const out = flags.get("out");
  if (!diffPath || !headTree || !out) {
    console.error(USAGE);
    return 2;
  }
  let clusterBudget = DEFAULT_CLUSTER_BUDGET;
  let packetBudget = DEFAULT_PACKET_BUDGET;
  try {
    const cb = flags.get("cluster-budget");
    const pb = flags.get("packet-budget");
    if (cb) clusterBudget = parseBudget(cb);
    if (pb) packetBudget = parseBudget(pb);
  } catch (e) {
    console.error(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  let diff: string;
  try {
    diff = await Bun.file(abs(diffPath)).text();
  } catch (e) {
    console.error(`cannot read --diff: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  let staticCandidates: Candidate[] | undefined;
  try {
    if (flags.get("static")) staticCandidates = loadCandidates(await readJson(abs(flags.get("static")!)));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  const plan = flags.get("route") ? loadPlan(await readJson(abs(flags.get("route")!))) : undefined;
  const relmap = flags.get("relmap") ? ((await readJson(abs(flags.get("relmap")!))) as RelatedMap) : undefined;
  const built = await buildPackets({
    diff,
    headTree: abs(headTree),
    clusterBudget,
    packetBudget,
    ...(staticCandidates ? { staticCandidates } : {}),
    ...(plan ? { plan } : {}),
    ...(relmap ? { relmap } : {}),
  });
  const file: PacketsFile = { packets: built.packets, passes: built.passes, diff };
  await Bun.write(abs(out), `${JSON.stringify(file, null, 2)}\n`);
  console.error(
    `finders packets: clusters=${built.plan.clusters.length} packets=${built.packets.length} passes=${built.passes.length} tokens=${built.packets.reduce((s, p) => s + p.tokens, 0)}`,
  );
  return 0;
}

async function runCmd(args: string[], call?: LlmCall): Promise<number> {
  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    console.log(USAGE);
    return args.length === 0 ? 2 : 0;
  }
  let flags: Map<string, string>;
  try {
    flags = parseFlags(args);
  } catch (e) {
    console.error(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  const packetsPath = flags.get("packets");
  const model = flags.get("model");
  const outDir = flags.get("out");
  if (!packetsPath || !model || !outDir) {
    console.error(USAGE);
    return 2;
  }
  let file: PacketsFile;
  try {
    file = loadPacketsFile(await readJson(abs(packetsPath)));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  let diff = file.diff ?? "";
  if (flags.get("diff")) {
    try {
      diff = await Bun.file(abs(flags.get("diff")!)).text();
    } catch (e) {
      console.error(`cannot read --diff: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
  }
  const lanesRaw = flags.get("lanes");
  let laneFilter: Set<string> | null = null;
  if (lanesRaw != null) {
    const names = lanesRaw
      .split(",")
      .map(s => s.trim())
      .filter(Boolean);
    const unknown = names.filter(n => !(FINDER_LANES as readonly string[]).includes(n));
    if (unknown.length > 0) {
      console.error(`unknown --lanes: ${unknown.join(", ")}\n${USAGE}`);
      return 2;
    }
    laneFilter = new Set(names);
  }
  const seedRaw = flags.get("seed");
  const rng = seedRaw != null ? mulberry32(Number(seedRaw)) : null;
  const packets = file.packets.map(p => (rng ? shufflePacket(p, rng) : p));
  const byId = new Map(packets.map(p => [p.id, p]));
  const passes = file.passes.filter(p => (laneFilter == null || laneFilter.has(p.lane)) && FINDER_LANES.includes(p.lane));
  const thinking = flags.get("thinking") ?? null;
  const dest = abs(outDir);
  const workDir = join(dest, "work");
  const repoName = flags.get("repo");
  let pack = goPack;
  let finderRepo: { name: string; pack: "go" | "react-ts" } = { name: repoName ?? "unknown/unknown", pack: "go" };
  if (repoName) {
    const repos = await loadRepos();
    const repo = repos.get(repoName);
    if (!repo) {
      console.error(`unknown --repo: ${repoName}\n${USAGE}`);
      return 2;
    }
    pack = getPack(repo.pack);
    finderRepo = repo;
  }
  const promptDir = join(dest, "finder-prompts");
  await materializeFinderPrompts(ROOT, promptDir, finderRepo, [...new Set(passes.map(p => p.lane))]);
  const spec: FinderModel = {
    slug: "cli",
    label: model,
    model,
    thinking,
    shuffle: rng != null,
    price: { input: 0, output: 0, cacheRead: 0 },
  };
  const concurrencyRaw = flags.get("concurrency");
  const concurrency =
    concurrencyRaw != null ? Number(concurrencyRaw) : (PROVIDER_CONCURRENCY[model.split("/")[0]!] ?? DEFAULT_CONCURRENCY);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    console.error(`--concurrency must be a positive integer, got ${concurrencyRaw}\n${USAGE}`);
    return 2;
  }
  const timeoutRaw = flags.get("timeout");
  const timeoutSec = timeoutRaw != null ? Number(timeoutRaw) : FINDER_TIMEOUT_S;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1) {
    console.error(`--timeout must be a positive integer of seconds, got ${timeoutRaw}\n${USAGE}`);
    return 2;
  }
  const meta: RunDirMeta = {
    job_id: `finders-${flags.get("pr") ?? "missing"}`,
    repo: flags.get("repo") ?? "unknown/unknown",
    pr: Number(flags.get("pr")),
    head_sha: flags.get("head-sha") ?? "0".repeat(40),
    base_sha: flags.get("base-sha") ?? "0".repeat(40),
    base_ref: flags.get("base-ref") ?? "master",
  };
  // Fail before spending passes: the run dir must pass consolidate's manifest validation.
  const metaCheck = await validateManifest({
    schema_version: 1,
    ...meta,
    created_at: new Date().toISOString(),
    max_inline: 15,
    lanes: [],
  });
  if (!metaCheck.ok) {
    console.error(`finders run: invalid manifest fields (--pr is required): ${metaCheck.errors.join("; ")}\n${USAGE}`);
    return 2;
  }
  const runnable: { pass: FinderPass; packet: Packet }[] = [];
  for (const pass of passes) {
    const packet = byId.get(pass.packet_id);
    if (!packet) {
      console.error(`finders run: missing packet ${pass.packet_id} for ${pass.lane}`);
      return 1;
    }
    runnable.push({ pass, packet });
  }
  let release: () => Promise<void>;
  try {
    release = await acquireRunLock(dest);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  let records: PassRecord[];
  try {
    records = await pool(runnable, concurrency, async ({ pass, packet }) => {
      const { stdout: _stdout, ...rec } = await runPass({ spec, packet, pass, promptDir, workDir, timeoutSec, call });
      console.error(
        `finders run: ${pass.lane} ${pass.packet_id} ${rec.skipped ? "reused " : ""}${rec.error ? rec.error : `${rec.result.findings.length} findings`} dropped=${rec.dropped ?? 0} clipped=${rec.clipped ?? 0} ${rec.ms}ms`,
      );
      return rec;
    });
  } finally {
    await release();
  }
  await mkdir(dest, { recursive: true });
  await writeRunDir({ outDir: dest, diff, meta, records, pack: pack.name });
  console.error(`finders run: ${records.length} passes -> ${dest}`);
  return 0;
}

/** `call` is a test seam for the finder model call (default: the direct API client). */
export async function findersCommand(args: string[], call?: LlmCall): Promise<number> {
  const argv = args[0] === "finders" ? args.slice(1) : args;
  const [sub, ...rest] = argv;
  if (!sub || sub === "-h" || sub === "--help") {
    console.log(USAGE);
    return sub ? 0 : 2;
  }
  if (sub === "packets") return packetsCmd(rest);
  if (sub === "run") return runCmd(rest, call);
  console.error(`unknown finders command: ${sub}\n${USAGE}`);
  return 2;
}

if (import.meta.main) {
  process.exitCode = await findersCommand(process.argv.slice(2));
}
