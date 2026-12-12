import { mkdir, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { completeVerdicts, expectedIdsFromLabelled, parseVerifierText } from "./parse.ts";
import { prepareBatches } from "./prepare.ts";
import type { ParsedVerdict } from "./types.ts";

const USAGE = `usage: verify prepare --labelled <file> --head <dir> --out <dir> [--batch-size N]
       verify parse --in <file-or-dir> --out <file> [--batches <prepare-out-dir>] [--labelled <file>]`;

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

async function loadJson(path: string): Promise<unknown> {
  return JSON.parse(await Bun.file(path).text()) as unknown;
}

async function writeJson(path: string, data: unknown): Promise<void> {
  await Bun.write(path, `${JSON.stringify(data, null, 2)}\n`);
}

async function prepareCmd(flags: Map<string, string>): Promise<number> {
  const labelledPath = flags.get("labelled");
  const head = flags.get("head");
  const outDir = flags.get("out");
  if (!labelledPath || !head || !outDir) {
    console.error(USAGE);
    return 2;
  }
  const sizeRaw = flags.get("batch-size") ?? "16";
  const batchSize = Number(sizeRaw);
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    console.error("batch-size must be an integer >= 1");
    return 2;
  }
  const labelled = await loadJson(resolve(labelledPath));
  const result = await prepareBatches(labelled, resolve(head), batchSize);
  const dest = resolve(outDir);
  await mkdir(dest, { recursive: true });
  await writeJson(join(dest, "manifest.json"), {
    batch_size: batchSize,
    finding_ids: result.finding_ids,
    batches: result.batches.map(b => ({
      file: `batch-${String(b.index).padStart(2, "0")}.json`,
      finding_ids: b.items.map(x => x.finding_id),
    })),
  });
  for (const b of result.batches) {
    await writeJson(join(dest, `batch-${String(b.index).padStart(2, "0")}.json`), b);
  }
  console.log(`verify prepare: ${result.finding_ids.length} findings ${result.batches.length} batches -> ${dest}`);
  return 0;
}

async function collectInputs(inPath: string): Promise<{ text: string; source: string }[]> {
  const st = await stat(inPath);
  if (st.isDirectory()) {
    const files: string[] = [];
    for await (const name of new Bun.Glob("*.json").scan({ cwd: inPath, onlyFiles: true })) {
      if (name === "manifest.json") continue;
      files.push(name);
    }
    files.sort();
    const out: { text: string; source: string }[] = [];
    for (const name of files) {
      const p = join(inPath, name);
      out.push({ text: await Bun.file(p).text(), source: p });
    }
    return out;
  }
  return [{ text: await Bun.file(inPath).text(), source: inPath }];
}

async function parseCmd(flags: Map<string, string>): Promise<number> {
  const inPath = flags.get("in");
  const outPath = flags.get("out");
  if (!inPath || !outPath) {
    console.error(USAGE);
    return 2;
  }
  const batchesDir = flags.get("batches");
  const manifest =
    batchesDir != null ? parseManifest(await loadJson(join(resolve(batchesDir), "manifest.json"))) : null;
  const inputs = await collectInputs(resolve(inPath));
  const parsed: ParsedVerdict[] = [];
  let parsedInputs = 0;
  for (const inp of inputs) {
    const got = parseVerifierText(inp.text);
    if ("error" in got) {
      console.error(`${inp.source}: ${got.error}`);
      const batchIds = manifest?.byStem.get(basename(inp.source).replace(/\.[^.]+$/, ""));
      if (batchIds != null) parsed.push(...completeVerdicts([], batchIds, UNPARSEABLE));
      continue;
    }
    if (got.length > 0) parsedInputs++;
    parsed.push(...got);
  }
  const labelledPath = flags.get("labelled");
  const expected =
    labelledPath != null
      ? expectedIdsFromLabelled(await loadJson(resolve(labelledPath)))
      : manifest?.findingIds;
  const verdicts = expected != null ? completeVerdicts(parsed, expected, UNPARSEABLE) : parsed;
  await writeJson(resolve(outPath), verdicts);
  console.log(`verify parse: ${verdicts.length} verdicts -> ${resolve(outPath)}`);
  if (parsedInputs === 0) {
    console.error("verify parse: no input parsed");
    return 1;
  }
  return 0;
}

const UNPARSEABLE = "unparseable verifier output";

function parseManifest(raw: unknown): { findingIds: string[]; byStem: Map<string, string[]> } {
  const m = raw as { finding_ids?: unknown; batches?: unknown };
  if (!Array.isArray(m?.finding_ids) || !Array.isArray(m.batches)) throw new Error("manifest.json: bad shape");
  const byStem = new Map<string, string[]>();
  for (const b of m.batches as { file: string; finding_ids: string[] }[]) {
    byStem.set(b.file.replace(/\.json$/, ""), b.finding_ids);
  }
  return { findingIds: m.finding_ids as string[], byStem };
}

export async function verifyCommand(args: string[]): Promise<number> {
  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    console.log(USAGE);
    return args.length === 0 ? 2 : 0;
  }
  const [sub, ...rest] = args;
  let flags: Map<string, string>;
  try {
    flags = parseFlags(rest);
  } catch (e) {
    console.error(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  try {
    if (sub === "prepare") return await prepareCmd(flags);
    if (sub === "parse") return await parseCmd(flags);
    console.error(`unknown command ${sub}\n${USAGE}`);
    return 2;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await verifyCommand(process.argv.slice(2));
}

