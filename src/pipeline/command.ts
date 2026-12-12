import { mkdir, symlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { loadGlobalConfig, loadRepos } from "../lib/config.ts";
import { renderShadow } from "../post/render.ts";
import { validateRun } from "../post/validate.ts";
import { decisionsKey } from "../route/clients.ts";
import { runV2Pipeline } from "./index.ts";

const USAGE =
  "usage: pipeline --head <dir> --base <dir> --diff <patch> --out <dir> [--finders-from <dir>] [--repo owner/name]";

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

export async function pipelineCommand(args: string[]): Promise<number> {
  const argv = args[0] === "pipeline" ? args.slice(1) : args;
  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    console.log(USAGE);
    return argv.length === 0 ? 2 : 0;
  }
  let flags: Map<string, string>;
  try {
    flags = parseFlags(argv);
  } catch (e) {
    console.error(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  const head = flags.get("head");
  const base = flags.get("base");
  const diff = flags.get("diff");
  const out = flags.get("out");
  if (!head || !base || !diff || !out) {
    console.error(USAGE);
    return 2;
  }
  const cfg = await loadGlobalConfig();
  if (cfg.stages && (cfg.stages.route.model === "openai" || (!flags.has("finders-from") && cfg.stages.triage?.enabled !== false)) && !decisionsKey(process.env)) {
    console.error("Set OPENAI_API_KEY before running a pipeline that uses OpenAI Decisions.");
    return 1;
  }
  const outDir = abs(out);
  const headDir = abs(head);
  await mkdir(outDir, { recursive: true });
  const tree = join(outDir, "tree");
  if (!existsSync(tree)) await symlink(headDir, tree);

  const repos = await loadRepos(cfg.root);
  const repoName = flags.get("repo") ?? "acme/example-service";
  const repo = repos.get(repoName);
  try {
    const result = await runV2Pipeline({
      cfg,
      repo,
      runDir: outDir,
      headDir,
      baseDir: abs(base),
      diffPath: abs(diff),
      findersFrom: flags.get("finders-from") ? abs(flags.get("finders-from")!) : undefined,
    });
    const checked = await validateRun(outDir);
    if (!checked.ok) {
      console.error(`invalid review:\n  ${checked.errors.join("\n  ")}`);
      return 1;
    }
    await renderShadow(outDir);
    console.log(result.reviewPath);
    for (const [stage, ms] of Object.entries(result.timings)) {
      console.error(`${stage}\t${ms}ms`);
    }
    return 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await pipelineCommand(process.argv.slice(2));
}
