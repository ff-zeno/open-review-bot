import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { candidateId } from "../consolidate/candidates.ts";
import type { ChangedRanges, Loc, RelatedMap, RelatedOptions, RelatedSymbol } from "../context/types.ts";
import type { Candidate } from "../lib/types.ts";
import { spawnGroup } from "../lib/omp-spawn.ts";
import { filesFromDiff } from "../route/cluster.ts";
import { clip, firstLines, normalizeRepoPath as staticNorm } from "../static/candidate.ts";
import { STATIC_CMD_TIMEOUT_S } from "../static/index.ts";
import { normalizeRepoPath } from "../prepare/match.ts";
import type { StackPack, StaticCheckOpts, StaticCheckResult } from "./types.ts";

export const REACT_GENERATED_GLOBS: readonly string[] = [
  "dist/**",
  "build/**",
  "**/*.gen.ts",
  "**/*.generated.ts",
  "**/*.generated.js",
  "**/__generated__/**",
  "**/generated/**",
  "**/openapi_client/**",
  "**/openapi_server/**",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "**/*.snap",
  "public/**",
  "**/*.svg",
  "**/*.png",
  "**/*.jpg",
  "**/*.jpeg",
  "**/*.gif",
  "**/*.webp",
  "**/*.ico",
];

const SOURCE_EXT = /\.(ts|tsx|js|jsx)$/;
const VERIFY_EXT = /\.(ts|tsx|js|jsx|css)$/;
const SKIP_DIRS: Record<string, true> = {
  node_modules: true,
  dist: true,
  build: true,
  ".git": true,
  coverage: true,
};

const IMPORT_RE =
  /(?:from\s+|import\s+|export\s+[^'"\n]*from\s+|require\(\s*|import\(\s*)['"]([^'"]+)['"]/g;

const REACT_LANES = [
  "correctness",
  "contracts",
  "security",
  "performance",
  "a11y-ux",
  "tests",
  "hygiene",
  "other-code",
  "docs-kb",
] as const;

/** Nearest `src/<area>/<feature>` directory; otherwise the file's directory. */
export function reactClusterKey(path: string): string {
  const p = normalizeRepoPath(path);
  const parts = p.split("/").filter(Boolean);
  if (parts.length === 0) return ".";
  const dirs = parts.slice(0, -1);
  const src = dirs.indexOf("src");
  if (src >= 0) {
    const feature = dirs.slice(0, src + 3);
    return feature.length > src ? feature.join("/") : "src";
  }
  return dirs.length === 0 ? "." : dirs.join("/");
}

function resolveImport(fromFile: string, spec: string, files: Set<string>): string | null {
  if (!(spec.startsWith("./") || spec.startsWith("../"))) return null;
  const base = normalizeRepoPath(join(dirname(fromFile), spec));
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.js`,
    `${base}/index.jsx`,
  ];
  for (const c of candidates) {
    const n = normalizeRepoPath(c);
    if (files.has(n)) return n;
  }
  return null;
}

function importsOf(path: string, text: string, files: Set<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  IMPORT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IMPORT_RE.exec(text))) {
    const spec = m[1];
    if (!spec) continue;
    const resolved = resolveImport(path, spec, files);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

function listSourceFiles(treeDir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(join(treeDir, rel || "."));
    } catch {
      return;
    }
    for (const name of entries) {
      if (SKIP_DIRS[name]) continue;
      const child = rel ? `${rel}/${name}` : name;
      let st;
      try {
        st = statSync(join(treeDir, child));
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(child);
      else if (SOURCE_EXT.test(name)) out.push(normalizeRepoPath(child));
    }
  };
  walk("");
  return out;
}

function readText(treeDir: string, rel: string): string | null {
  try {
    return readFileSync(join(treeDir, rel), "utf8");
  } catch {
    return null;
  }
}

function locAt(file: string, symbol?: string): Loc {
  return symbol ? { file, line: 1, symbol } : { file, line: 1 };
}

async function reactRelatedContext(
  treeDir: string,
  changed: ChangedRanges[],
  opts: RelatedOptions,
): Promise<RelatedMap> {
  const out: RelatedMap = {};
  for (const c of changed) out[c.path] = [];
  const sources = listSourceFiles(treeDir);
  const fileSet = new Set(sources);
  const texts = new Map<string, string>();
  const graph = new Map<string, string[]>();
  for (const f of sources) {
    const text = readText(treeDir, f);
    if (text == null) continue;
    texts.set(f, text);
    graph.set(f, importsOf(f, text, fileSet));
  }
  const importers = new Map<string, string[]>();
  for (const [from, tos] of graph) {
    for (const to of tos) {
      const arr = importers.get(to);
      if (arr) arr.push(from);
      else importers.set(to, [from]);
    }
  }

  for (const c of changed) {
    const path = normalizeRepoPath(c.path);
    if (!VERIFY_EXT.test(path) || c.lines.length === 0) continue;
    const callees = (graph.get(path) ?? []).map(f => locAt(f));
    const callers = (importers.get(path) ?? []).map(f => locAt(f));
    const related: RelatedSymbol = {
      symbol: path.split("/").pop() ?? path,
      kind: "module",
      callers,
      callees,
      snippets: [],
    };
    let budget = opts.maxBytesPerFile;
    const seen = new Set<string>();
    for (const loc of [...callees, ...callers]) {
      if (budget <= 0) break;
      if (seen.has(loc.file) || loc.file === path) continue;
      seen.add(loc.file);
      const text = texts.get(loc.file) ?? readText(treeDir, loc.file);
      if (!text) continue;
      const snip = firstLines(text, 40).trimEnd();
      const size = Buffer.byteLength(snip);
      if (size === 0 || size > budget) continue;
      budget -= size;
      related.snippets.push({ loc, text: snip });
    }
    out[path] = [related];
  }
  return out;
}

function changedSourceFiles(diffPatch: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const f of filesFromDiff(diffPatch)) {
    const p = normalizeRepoPath(f.path);
    if (seen.has(p) || !VERIFY_EXT.test(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

function tscCandidate(file: string, line: number, message: string): Candidate {
  const title = clip(message, 120);
  const origin = "tsc";
  return {
    id: candidateId("static", origin, file, line, title),
    severity: "MEDIUM",
    category: "correctness",
    confidence: "medium",
    file,
    line,
    title,
    problem: clip(message, 800),
    evidence: "",
    fix: "",
    agent_prompt: clip(`${file}:${line} ${message}`, 800),
    source: "static",
    lane: "static",
    origin,
  };
}

function eslintCandidate(file: string, line: number, message: string, ruleId: string): Candidate {
  const title = clip(ruleId ? `${ruleId}: ${message}` : message, 120);
  const origin = ruleId ? `eslint:${ruleId}` : "eslint";
  return {
    id: candidateId("static", origin, file, line, title),
    severity: "LOW",
    category: "hygiene",
    confidence: "medium",
    file,
    line,
    title,
    problem: clip(message, 800),
    evidence: "",
    fix: "",
    agent_prompt: clip(`${file}:${line} ${message}`, 800),
    source: "static",
    lane: "static",
    origin,
  };
}

const TSC_LINE = /^(.+)\((\d+),\d+\): error TS\d+: (.+)$/;

function parseTsc(stdout: string, headDir: string, changed: Set<string>): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const raw of stdout.split("\n")) {
    const m = TSC_LINE.exec(raw.trim());
    if (!m) continue;
    const file = staticNorm(m[1]!, headDir);
    const line = Number(m[2]);
    if (!changed.has(normalizeRepoPath(file))) continue;
    const c = tscCandidate(normalizeRepoPath(file), line, m[3]!.trim());
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    out.push(c);
  }
  return out;
}

function parseEslintJson(raw: string, headDir: string, changed: Set<string>): Candidate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const file of parsed) {
    if (file == null || typeof file !== "object") continue;
    const rec = file as { filePath?: unknown; messages?: unknown };
    if (typeof rec.filePath !== "string" || !Array.isArray(rec.messages)) continue;
    const path = normalizeRepoPath(staticNorm(rec.filePath, headDir));
    if (!changed.has(path)) continue;
    for (const msg of rec.messages) {
      if (msg == null || typeof msg !== "object") continue;
      const m = msg as { line?: unknown; message?: unknown; ruleId?: unknown; severity?: unknown };
      if (typeof m.message !== "string") continue;
      const line = typeof m.line === "number" && m.line >= 1 ? m.line : 1;
      const ruleId = typeof m.ruleId === "string" ? m.ruleId : "";
      const c = eslintCandidate(path, line, m.message, ruleId);
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      out.push(c);
    }
  }
  return out;
}

async function reactStaticChecks(opts: StaticCheckOpts): Promise<StaticCheckResult> {
  const errors: string[] = [];
  const timings: Record<string, number> = {};
  const candidates: Candidate[] = [];
  const log = opts.log ?? ((msg: string) => console.error(msg));
  const nm = join(opts.headDir, "node_modules");
  if (!existsSync(nm)) {
    const msg = "react-ts static: skip tsc/eslint (no node_modules in checkout)";
    log(msg);
    errors.push(msg);
    return { candidates, timings, errors };
  }
  const changed = new Set(changedSourceFiles(opts.diffPatch));
  const timeoutSec = opts.timeoutSec ?? STATIC_CMD_TIMEOUT_S;

  const tscBin = join(opts.headDir, "node_modules/.bin/tsc");
  const tsconfig = join(opts.headDir, "tsconfig.json");
  const t0 = performance.now();
  if (!existsSync(tscBin)) {
    const msg = "react-ts static: skip tsc (no node_modules/.bin/tsc)";
    log(msg);
    errors.push(msg);
  } else if (!existsSync(tsconfig)) {
    const msg = "react-ts static: skip tsc (no tsconfig.json)";
    log(msg);
    errors.push(msg);
  } else {
    const run = await spawnGroup([tscBin, "--noEmit", "-p", tsconfig], {
      cwd: opts.headDir,
      timeoutSec,
      signal: opts.signal,
    });
    if (run.timedOut) errors.push(`react-ts static: tsc timed out after ${timeoutSec}s`);
    else candidates.push(...parseTsc(`${run.stdout}\n${run.stderr}`, opts.headDir, changed));
  }
  timings.tsc = Math.round(performance.now() - t0);

  const eslintBin = join(opts.headDir, "node_modules/.bin/eslint");
  const e0 = performance.now();
  const lintFiles = [...changed].filter(p => SOURCE_EXT.test(p));
  if (!existsSync(eslintBin)) {
    const msg = "react-ts static: skip eslint (no node_modules/.bin/eslint)";
    log(msg);
    errors.push(msg);
  } else if (lintFiles.length === 0) {
    log("react-ts static: skip eslint (no changed JS/TS files)");
  } else {
    const run = await spawnGroup([eslintBin, "--no-error-on-unmatched-pattern", "-f", "json", "--", ...lintFiles], {
      cwd: opts.headDir,
      timeoutSec,
      signal: opts.signal,
    });
    if (run.timedOut) errors.push(`react-ts static: eslint timed out after ${timeoutSec}s`);
    else {
      const parsed = parseEslintJson(run.stdout, opts.headDir, changed);
      if (parsed.length === 0 && run.code !== 0 && run.stdout.trim().length === 0) {
        const msg = `react-ts static: eslint skipped (${(run.stderr.trim() || `exit ${run.code}`).slice(0, 200)})`;
        log(msg);
        errors.push(msg);
      } else candidates.push(...parsed);
    }
  }
  timings.eslint = Math.round(performance.now() - e0);
  return { candidates, timings, errors };
}

export const reactTsPack: StackPack = {
  name: "react-ts",
  generatedGlobs: REACT_GENERATED_GLOBS,
  defaultLanes: REACT_LANES,
  clusterKey: reactClusterKey,
  relatedContext: reactRelatedContext,
  verifyFilter(path: string): boolean {
    return VERIFY_EXT.test(normalizeRepoPath(path));
  },
  expandPath(): boolean {
    return false;
  },
  staticChecks: reactStaticChecks,
};
