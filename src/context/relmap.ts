import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { ROOT } from "../lib/config.ts";
import { splitUnifiedDiff } from "../prepare/diff.ts";
import { isDenied } from "../prepare/egress.ts";
import type { ChangedRanges, Loc, RelatedMap, RelatedOptions, RelatedSymbol } from "./types.ts";

/** Reference caps per changed symbol; snippets are bounded separately by bytes. */
const MAX_CALLERS = 20;
const MAX_CALLEES = 30;
/** `x.Method` with no same-package or imported match resolves globally only below this many candidates. */
const MAX_SELECTOR_CANDIDATES = 3;
/** A callee snippet shows at most this many lines of its declaration. */
const MAX_DEF_LINES = 60;
/** A caller snippet shows this many lines either side of the reference. */
const CALLER_CONTEXT = 6;

const HELPER_DIR = join(import.meta.dir, "gotags");

interface HelperRef {
  file: string;
  line: number;
  symbol?: string;
  start: number;
  end: number;
  /** Callees only: kind of the referenced declaration. */
  kind?: string;
}

interface HelperSymbol {
  symbol: string;
  kind: string;
  start: number;
  end: number;
  callers: HelperRef[] | null;
  callees: HelperRef[] | null;
}

interface HelperResponse {
  files: Record<string, HelperSymbol[] | null>;
  goFiles: number;
  parseErrors: number;
}

/** Builds the Go helper once per source revision into work/cache. */
async function helperBinary(): Promise<string> {
  const src = await Bun.file(join(HELPER_DIR, "main.go")).arrayBuffer();
  const hash = new Bun.CryptoHasher("sha256").update(src).digest("hex").slice(0, 16);
  const cacheDir = join(ROOT, "work/cache");
  const bin = join(cacheDir, `gotags-${hash}`);
  if (await Bun.file(bin).exists()) return bin;
  await mkdir(cacheDir, { recursive: true });
  const tmp = `${bin}.${process.pid}.tmp`;
  const proc = Bun.spawn(["go", "build", "-o", tmp, "main.go"], {
    cwd: HELPER_DIR,
    env: { ...process.env, GOWORK: "off", GOFLAGS: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`go build gotags failed (${code}): ${err.trim()}`);
  await rename(tmp, bin);
  return bin;
}

async function runHelper(treeDir: string, changed: ChangedRanges[]): Promise<HelperResponse> {
  const bin = await helperBinary();
  const req = JSON.stringify({
    root: treeDir,
    changed,
    maxCallers: MAX_CALLERS,
    maxCallees: MAX_CALLEES,
    maxSelectorCandidates: MAX_SELECTOR_CANDIDATES,
  });
  const proc = Bun.spawn([bin], { stdin: new TextEncoder().encode(req), stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`gotags failed (${code}): ${err.trim()}`);
  return JSON.parse(out) as HelperResponse;
}

function loc(file: string, line: number, symbol: string | undefined): Loc {
  return symbol ? { file, line, symbol } : { file, line };
}

/** True when sorted inclusive `ranges` cover every line of [start, end]. */
function covered(ranges: [number, number][] | undefined, start: number, end: number): boolean {
  if (!ranges) return false;
  let line = start;
  for (const [a, b] of ranges) {
    if (a > line) break;
    if (b >= line) line = b + 1;
    if (line > end) return true;
  }
  return false;
}

interface SnippetCandidate {
  loc: Loc;
  start: number;
  end: number;
}

function calleeCandidate(r: HelperRef): SnippetCandidate {
  return { loc: loc(r.file, r.start, r.symbol), start: r.start, end: Math.min(r.end, r.start + MAX_DEF_LINES - 1) };
}

function callerCandidate(r: HelperRef): SnippetCandidate {
  const start = Math.max(r.start, r.line - CALLER_CONTEXT);
  const end = Math.min(r.end, r.line + CALLER_CONTEXT);
  return { loc: loc(r.file, start, r.symbol), start, end };
}

/**
 * Snippet order for one symbol: called functions and callers alternate so neither list starves the
 * other; referenced types, consts and vars come last because their names alone often suffice.
 */
function snippetQueue(callers: HelperRef[], callees: HelperRef[]): SnippetCandidate[] {
  const code = callees.filter(r => r.kind === "func" || r.kind === "method");
  const decls = callees.filter(r => r.kind !== "func" && r.kind !== "method");
  const out: SnippetCandidate[] = [];
  const n = Math.max(code.length, callers.length);
  for (let i = 0; i < n; i++) {
    const ce = code[i];
    if (ce) out.push(calleeCandidate(ce));
    const cr = callers[i];
    if (cr) out.push(callerCandidate(cr));
  }
  for (const r of decls) out.push(calleeCandidate(r));
  return out;
}

class LineCache {
  private readonly files = new Map<string, string[] | null>();
  constructor(private readonly root: string) {}

  async lines(file: string): Promise<string[] | null> {
    if (!this.files.has(file)) {
      const f = Bun.file(join(this.root, file));
      this.files.set(file, (await f.exists()) ? (await f.text()).split("\n") : null);
    }
    return this.files.get(file) ?? null;
  }
}

/**
 * Related-code map for changed Go files: for each top-level declaration overlapping a changed
 * range, the declarations that reference it (callers) and that it references (callees), plus
 * verbatim snippets of both within `maxBytesPerFile` per changed file. Snippets the changed
 * ranges fully cover are omitted because the diff already shows them. Non-Go and deleted files
 * map to [].
 */
export interface RelatedCodeOptions extends RelatedOptions {
  denyPaths?: readonly string[];
}

export async function relatedCode(
  treeDir: string,
  changed: ChangedRanges[],
  opts: RelatedCodeOptions,
): Promise<RelatedMap> {
  const denyPaths = opts.denyPaths ?? [];
  const out: RelatedMap = {};
  const changedBy = new Map<string, [number, number][]>();
  for (const c of changed) {
    out[c.path] = [];
    if (isDenied(c.path, denyPaths)) continue;
    changedBy.set(c.path, [...(changedBy.get(c.path) ?? []), ...c.lines]);
  }
  for (const ranges of changedBy.values()) ranges.sort((x, y) => x[0] - y[0]);
  const goChanged = [...changedBy]
    .filter(([path, lines]) => path.endsWith(".go") && lines.length > 0)
    .map(([path, lines]) => ({ path, lines }));
  if (goChanged.length === 0) return out;

  const res = await runHelper(treeDir, goChanged);
  const cache = new LineCache(treeDir);
  for (const c of goChanged) {
    const syms = res.files[c.path] ?? [];
    const related: RelatedSymbol[] = [];
    const queues: SnippetCandidate[][] = [];
    for (const s of syms) {
      const callers = (s.callers ?? []).filter(r => !isDenied(r.file, denyPaths));
      const callees = (s.callees ?? []).filter(r => !isDenied(r.file, denyPaths));
      related.push({
        symbol: s.symbol,
        kind: s.kind,
        callers: callers.map(r => loc(r.file, r.line, r.symbol)),
        callees: callees.map(r => loc(r.file, r.line, r.symbol)),
        snippets: [],
      });
      queues.push(snippetQueue(callers, callees));
    }
    const seen = new Set<string>();
    let budget = opts.maxBytesPerFile;
    // Round-robin across symbols so the first large declaration cannot take the whole budget.
    for (let round = 0, progressed = true; progressed && budget > 0; round++) {
      progressed = false;
      for (let i = 0; i < queues.length; i++) {
        const cand = queues[i]![round];
        if (!cand) continue;
        progressed = true;
        const key = `${cand.loc.file}:${cand.start}`;
        if (seen.has(key) || isDenied(cand.loc.file, denyPaths) || covered(changedBy.get(cand.loc.file), cand.start, cand.end)) continue;
        const lines = await cache.lines(cand.loc.file);
        if (!lines) continue;
        const text = lines.slice(cand.start - 1, cand.end).join("\n").trimEnd();
        const size = Buffer.byteLength(text);
        if (size === 0 || size > budget) continue;
        seen.add(key);
        budget -= size;
        related[i]!.snippets.push({ loc: cand.loc, text });
      }
    }
    out[c.path] = related;
  }
  return out;
}

/**
 * Head-side changed lines per file: added lines, plus the head line where a deletion happened
 * (so deletion-only edits still mark their enclosing declaration). Adjacent lines merge into
 * ranges. Deleted files are skipped.
 */
export function changedRanges(patch: string): ChangedRanges[] {
  const out: ChangedRanges[] = [];
  for (const f of splitUnifiedDiff(patch)) {
    if (f.path.length === 0 || /^\+\+\+ \/dev\/null$/m.test(f.text)) continue;
    const touched = new Set<number>();
    let head = 0;
    let inHunk = false;
    for (const raw of f.text.split("\n")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (m) {
        head = Number(m[1]);
        inHunk = true;
        continue;
      }
      if (!inHunk) continue;
      const ch = raw.charAt(0);
      if (ch === "+") touched.add(head++);
      else if (ch === "-") touched.add(Math.max(head, 1));
      else if (ch === " ") head++;
    }
    const lines: [number, number][] = [];
    for (const n of [...touched].sort((a, b) => a - b)) {
      const last = lines[lines.length - 1];
      if (last && n <= last[1] + 1) last[1] = n;
      else lines.push([n, n]);
    }
    if (lines.length > 0) out.push({ path: f.path, lines });
  }
  return out;
}
