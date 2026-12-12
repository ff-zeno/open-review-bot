import { isAbsolute, join, resolve } from "node:path";
import { ROOT } from "../lib/config.ts";
import { runStatic } from "./index.ts";

const USAGE =
  "usage: static --head <dir> --base <dir> --diff <patch> --rules <dir> [--deadcode-modules a,b] [--base-sha <sha>] --out <file>";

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

export async function staticCommand(args: string[]): Promise<number> {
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
  const head = flags.get("head");
  const base = flags.get("base");
  const diff = flags.get("diff");
  const rules = flags.get("rules");
  const out = flags.get("out");
  if (!head || !base || !diff || !rules || !out) {
    console.error(USAGE);
    return 2;
  }
  const modules = (flags.get("deadcode-modules") ?? "")
    .split(",")
    .map(s => s.trim())
    .filter(s => s.length > 0);
  const toolsBin = flags.get("tools-bin") ?? join(ROOT, "work/tools/bin");
  let diffPatch: string;
  try {
    diffPatch = await Bun.file(abs(diff)).text();
  } catch (e) {
    console.error(`cannot read --diff: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const result = await runStatic({
    root: ROOT,
    ruleDir: abs(rules),
    headDir: abs(head),
    baseDir: abs(base),
    deadcodeModules: modules,
    diffPatch,
    toolsBin: abs(toolsBin),
    baseSha: flags.get("base-sha") ?? null,
  });
  await Bun.write(abs(out), `${JSON.stringify(result, null, 2)}\n`);
  console.log(
    `static: ${result.candidates.length} candidates opengrep=${result.timings.opengrep ?? 0}ms deadcode=${result.timings.deadcode ?? 0}ms errors=${result.errors.length}`,
  );
  for (const err of result.errors) console.error(err);
  return 0;
}

if (import.meta.main) {
  process.exitCode = await staticCommand(process.argv.slice(2));
}
