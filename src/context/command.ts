import { isAbsolute, resolve } from "node:path";
import { getPack, goPack } from "../packs/index.ts";
import { changedRanges } from "./relmap.ts";

const USAGE = "usage: relmap --tree <head dir> --diff <patch> [--max-bytes-per-file N] [--pack go|react-ts] --out <file>";
/** #1643: 16000 shows the needed code for 3 of 17 sampled issues where 8000 shows 1. */
const DEFAULT_MAX_BYTES_PER_FILE = 16000;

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

export async function relmapCommand(args: string[]): Promise<number> {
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
  const tree = flags.get("tree");
  const diff = flags.get("diff");
  const out = flags.get("out");
  const maxRaw = flags.get("max-bytes-per-file");
  const maxBytesPerFile = maxRaw === undefined ? DEFAULT_MAX_BYTES_PER_FILE : Number(maxRaw);
  const packName = flags.get("pack") ?? "go";
  let pack;
  try {
    pack = packName === "go" ? goPack : getPack(packName);
  } catch (e) {
    console.error(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  if (!tree || !diff || !out || !Number.isInteger(maxBytesPerFile) || maxBytesPerFile < 0) {
    console.error(USAGE);
    return 2;
  }
  let patch: string;
  try {
    patch = await Bun.file(abs(diff)).text();
  } catch (e) {
    console.error(`cannot read --diff: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const started = performance.now();
  let map;
  try {
    map = await pack.relatedContext(abs(tree), changedRanges(patch), { maxBytesPerFile });
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  const ms = Math.round(performance.now() - started);
  const body = `${JSON.stringify(map, null, 2)}\n`;
  await Bun.write(abs(out), body);
  const files = Object.keys(map).length;
  const symbols = Object.values(map).reduce((n, s) => n + s.length, 0);
  console.log(`relmap: ${files} files ${symbols} symbols ${Buffer.byteLength(body)} bytes ${ms}ms`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = await relmapCommand(process.argv.slice(2));
}
