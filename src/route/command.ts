import { isAbsolute, resolve } from "node:path";
import { filesFromDiff } from "./cluster.ts";
import { route } from "./index.ts";
import { DEFAULT_LANES, type DecideMode, type RouteFile, type RouteStats } from "./types.ts";

const USAGE =
  "usage: route (--files <json> | --diff <patch>) [--lanes a,b] [--rules <yml>] [--decide none|jev|openai|mercury] [--criticality on|off] [--out <file>]";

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

function parseDecide(raw: string | undefined): DecideMode {
  const v = raw ?? "none";
  if (v === "none" || v === "jev" || v === "openai" || v === "mercury") return v;
  throw new Error(`--decide must be none|jev|openai|mercury, got ${v}`);
}

function parseFilesJson(raw: unknown): RouteFile[] {
  if (!Array.isArray(raw)) throw new Error("--files must be a JSON array");
  const files: RouteFile[] = [];
  for (const row of raw) {
    if (row == null || typeof row !== "object" || Array.isArray(row)) throw new Error("--files entries must be objects");
    const o = row as { path?: unknown; added?: unknown; removed?: unknown; patch?: unknown };
    if (typeof o.path !== "string" || o.path.length === 0) throw new Error("--files entry missing path");
    const added = typeof o.added === "number" ? o.added : 0;
    const removed = typeof o.removed === "number" ? o.removed : 0;
    const file: RouteFile = { path: o.path, added, removed };
    if (typeof o.patch === "string") file.patch = o.patch;
    files.push(file);
  }
  return files;
}

export async function routeCommand(args: string[]): Promise<number> {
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
  const filesPath = flags.get("files");
  const diffPath = flags.get("diff");
  if (!filesPath && !diffPath) {
    console.error(USAGE);
    return 2;
  }
  let files: RouteFile[];
  try {
    if (filesPath) {
      files = parseFilesJson(JSON.parse(await Bun.file(abs(filesPath)).text()));
    } else {
      files = filesFromDiff(await Bun.file(abs(diffPath!)).text());
    }
  } catch (e) {
    console.error(`cannot read input: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const lanes = (flags.get("lanes") ?? DEFAULT_LANES.join(","))
    .split(",")
    .map(s => s.trim())
    .filter(s => s.length > 0);
  let decide: DecideMode;
  let criticality: boolean;
  try {
    decide = parseDecide(flags.get("decide"));
    const crit = flags.get("criticality") ?? "off";
    if (crit !== "on" && crit !== "off") throw new Error(`--criticality must be on|off, got ${crit}`);
    criticality = crit === "on";
  } catch (e) {
    console.error(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  const stats: RouteStats = { calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, errors: 0 };
  let plan;
  try {
    plan = await route(
      { files, lanes },
      {
        decide,
        criticality,
        rulesPath: flags.get("rules") ? abs(flags.get("rules")!) : undefined,
        stats,
      },
    );
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  const text = `${JSON.stringify(plan, null, 2)}\n`;
  const out = flags.get("out");
  if (out) await Bun.write(abs(out), text);
  else console.log(text);
  console.error(
    `route: clusters=${plan.clusters.length} files=${files.length} decide=${decide} calls=${stats.calls} errors=${stats.errors} cost_usd=${stats.cost_usd.toFixed(6)}`,
  );
  return 0;
}

if (import.meta.main) {
  process.exitCode = await routeCommand(process.argv.slice(2));
}

