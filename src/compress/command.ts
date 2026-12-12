import { isAbsolute, resolve } from "node:path";
import { compressDiff, estimateTokens } from "./compress.ts";

const USAGE = "usage: compress --diff <patch> --budget <n> [--per-file-cap <0-1>] [--head-tree <dir>] [--out <file>]";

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

function parseBudget(raw: string): number {
  const m = /^(\d+(?:\.\d+)?)([kKmM])?$/.exec(raw.trim());
  if (!m) throw new Error(`invalid --budget: ${raw}`);
  let n = Number(m[1]);
  const suf = m[2]?.toLowerCase();
  if (suf === "k") n *= 1000;
  else if (suf === "m") n *= 1_000_000;
  return Math.floor(n);
}

export async function compressCommand(args: string[]): Promise<number> {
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
  const budgetRaw = flags.get("budget");
  if (!diffPath || !budgetRaw) {
    console.error(USAGE);
    return 2;
  }
  let budget: number;
  try {
    budget = parseBudget(budgetRaw);
  } catch (e) {
    console.error(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  let diff: string;
  try {
    diff = await Bun.file(isAbsolute(diffPath) ? diffPath : resolve(diffPath)).text();
  } catch (e) {
    console.error(`cannot read --diff: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const capRaw = flags.get("per-file-cap");
  const perFileCap = capRaw != null ? Number(capRaw) : undefined;
  if (capRaw != null && !Number.isFinite(perFileCap)) {
    console.error(`invalid --per-file-cap: ${capRaw}\n${USAGE}`);
    return 2;
  }
  const headTreeRaw = flags.get("head-tree");
  const headTree = headTreeRaw != null ? (isAbsolute(headTreeRaw) ? headTreeRaw : resolve(headTreeRaw)) : undefined;
  const result = compressDiff(diff, {
    tokenBudget: budget,
    ...(perFileCap != null ? { perFileCap } : {}),
    ...(headTree != null ? { headTree } : {}),
  });
  const json = `${JSON.stringify(result, null, 2)}\n`;
  const out = flags.get("out");
  if (out) await Bun.write(isAbsolute(out) ? out : resolve(out), json);
  else process.stdout.write(json);
  console.error(
    `compress: kept=${result.files.length} dropped=${result.dropped.length} tokens=${result.total_tokens}/${budget} raw=${estimateTokens(diff)}`,
  );
  return 0;
}

if (import.meta.main) {
  process.exitCode = await compressCommand(process.argv.slice(2));
}
