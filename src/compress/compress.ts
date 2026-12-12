// Diff compression ladder ported from PR-Agent (The-PR-Agent/pr-agent), MIT.
// Sources: pr_agent/algo/pr_processing.py, git_patch_processing.py, language_handler.py
// (omit_deletion_hunks, handle_patch_deletions, AUTO_GENERATED_FILES_EXACT, generated_code_ignore.toml).
// Ported behaviours: drop deletion-only hunks from mixed files, skip generated/vendored/lock/binary
// files, collapse rename-only changes, keep deletion-only files as symbol stubs, rank hunks by
// file risk + hunk signals, cap per-file share, trim lowest-ranked hunks into a token budget.
// Optional: Go enclosing-func expansion from a head tree; expansion is the first thing trimmed.

import { splitUnifiedDiff } from "../prepare/diff.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expandGoHunks } from "./goexpand.ts";
import { matchGlob, matchesAny, normalizeRepoPath } from "../prepare/match.ts";
import { goPack } from "../packs/go.ts";
import type {
  CompressedDiff,
  CompressedFile,
  CompressOpts,
  DroppedFile,
  DropReason,
  FileStatus,
  RiskGlob,
} from "./types.ts";

export const DEFAULT_PER_FILE_CAP = 0.15;

const LOCK_NAMES: Record<string, true> = {
  "package-lock.json": true,
  "yarn.lock": true,
  "pnpm-lock.yaml": true,
  "composer.lock": true,
  "Gemfile.lock": true,
  "poetry.lock": true,
  "go.sum": true,
  ".terraform.lock.hcl": true,
  "uv.lock": true,
  "Cargo.lock": true,
  "Pipfile.lock": true,
  "mix.lock": true,
  "pubspec.lock": true,
  "bun.lockb": true,
  "bun.lock": true,
};


const VENDORED_GLOBS = ["**/vendor/**", "**/node_modules/**", "**/third_party/**"];

const BINARY_EXT =
  /\.(png|jpg|jpeg|gif|webp|ico|bmp|pdf|zip|gz|tgz|7z|rar|tar|bz2|xz|woff2?|ttf|eot|mp3|mp4|webm|wasm|so|dylib|dll|exe|bin|jar|class|[oa]|pyc|parquet|avro|sqlite)$/i;

const PATH_SIGNALS: Array<{ re: RegExp; score: number }> = [
  { re: /auth|oauth|oidc|jwt|passwd|password|rbac|(^|\/)iam(\/|$)/i, score: 8 },
  { re: /billing|payment|invoice|ledger|payout|refund|stripe|(^|\/)cost/i, score: 8 },
  { re: /(^|\/)migrations?(\/|$)|(^|\/)migrate(\/|$)/i, score: 7 },
  { re: /\.sql$|\/sql\/|singlestore|postgres|mysql|database|\/queries?\//i, score: 6 },
  { re: /\.proto$|\/proto\/|protobuf|\/grpc\//i, score: 6 },
  { re: /mutex|rwlock|spinlock|concurren|\/sync\/|goroutine/i, score: 5 },
  { re: /\/httpx?(\/|$|\.)|\/client(\/|$|\.)|webhook|\/providers?\//i, score: 4 },
];

const CONTENT_SIGNALS: Array<{ re: RegExp; score: number }> = [
  { re: /\b(oauth|oidc|jwt|bearer|password|csrf|api[_-]?key|set-cookie)\b/i, score: 8 },
  { re: /\b(amount|currency|invoice|refund|billing|ledger|cents|payout)\b/i, score: 8 },
  { re: /\b(ALTER TABLE|CREATE TABLE|DROP TABLE|migration)\b/i, score: 7 },
  { re: /\b(SELECT|INSERT|UPDATE|DELETE FROM|JOIN|QueryContext|ExecContext)\b/, score: 6 },
  { re: /\b(protobuf|grpc\.|proto\.)\b/i, score: 6 },
  { re: /\b(sync\.(Mutex|WaitGroup|Once)|atomic\.|deadlock|race detector)\b/, score: 5 },
  { re: /\b(http\.(Get|Post|Client|NewRequest)|webhook)\b/, score: 4 },
];

const DECL = /^(?:func(?: \([^)]+\))?|type|const|var) (\w+)/;

type Piece = {
  text: string;
  tokens: number;
  rank: number;
  range: [number, number] | null;
  order: number;
  expanded: boolean;
  core: Piece[] | null;
};

type WorkFile = {
  path: string;
  status: FileStatus;
  risk: number;
  header: string;
  pieces: Piece[];
  stub: boolean;
};

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function compressDiff(diff: string, opts: CompressOpts): CompressedDiff {
  const tokenBudget = Number.isFinite(opts.tokenBudget) ? Math.max(0, Math.floor(opts.tokenBudget)) : 0;
  const perFileCap = clampCap(opts.perFileCap);
  const dropped: DroppedFile[] = [];
  const work: WorkFile[] = [];
  const headCache = new Map<string, string | null>();
  const generatedGlobs = opts.generatedGlobs ?? goPack.generatedGlobs;
  const expandPath = opts.expandPath ?? goPack.expandPath;

  for (const raw of splitUnifiedDiff(diff)) {
    const path = normalizeRepoPath(raw.path);
    if (path.length === 0) continue;
    const classified = classifyFile(path, raw.text, opts.riskGlobs, opts.headTree, headCache, generatedGlobs, expandPath);
    if ("drop" in classified) {
      dropped.push({ path, reason: classified.drop });
      continue;
    }
    work.push(classified.work);
  }

  applyPerFileCap(work, Math.floor(tokenBudget * perFileCap), dropped);
  trimToBudget(work, tokenBudget, dropped);

  const files: CompressedFile[] = [];
  let total = 0;
  for (const f of work) {
    if (f.pieces.length === 0) continue;
    const patch = reconstruct(f);
    const tokens = estimateTokens(patch);
    files.push({ path: f.path, status: f.status, risk: f.risk, tokens, patch });
    total += tokens;
  }
  files.sort((a, b) => b.risk - a.risk || a.path.localeCompare(b.path));
  return { files, dropped, total_tokens: total };
}

function clampCap(raw: number | undefined): number {
  if (raw == null || !Number.isFinite(raw)) return DEFAULT_PER_FILE_CAP;
  if (raw <= 0) return DEFAULT_PER_FILE_CAP;
  if (raw > 1) return 1;
  return raw;
}

function classifyFile(
  path: string,
  text: string,
  riskGlobs: RiskGlob[] | undefined,
  headTree: string | undefined,
  headCache: Map<string, string | null>,
  generatedGlobs: readonly string[],
  expandPath: (path: string) => boolean,
): { drop: DropReason } | { work: WorkFile } {
  const status = fileStatus(text);
  if (isLockfile(path)) return { drop: "lockfile" };
  if (isBinary(path, text)) return { drop: "binary" };
  if (isGenerated(path, text, generatedGlobs)) return { drop: "generated" };

  const { header, hunks } = splitHunks(text);
  const keptHunks = hunks.filter(hunkHasAddition);
  if (keptHunks.length === 0) {
    if (status === "renamed" && hunks.length === 0) return { drop: "rename-only" };
    if (status === "deleted" || hunks.length > 0) {
      return { work: deletionWork(path, text, riskGlobs) };
    }
    if (status === "renamed") return { drop: "rename-only" };
  }

  const patch = keptHunks.length > 0 ? header + keptHunks.join("") : text;
  const risk = fileRisk(path, patch, riskGlobs);
  let pieces: Piece[] =
    keptHunks.length > 0
      ? keptHunks.map((hunk, order) => pieceFromHunk(hunk, risk, order))
      : [{ text: patch, tokens: estimateTokens(patch), rank: risk, range: null, order: 0, expanded: false, core: null }];
  if (keptHunks.length > 0 && headTree && expandPath(path) && status !== "deleted") {
    const src = readHead(headTree, path, headCache);
    if (src != null) pieces = piecesFromGo(keptHunks, src, risk);
  }
  return {
    work: { path, status, risk, header: keptHunks.length > 0 ? header : "", pieces, stub: false },
  };
}

function deletionWork(path: string, text: string, riskGlobs: RiskGlob[] | undefined): WorkFile {
  const stub = deletionStub(path, text);
  const risk = fileRisk(path, text, riskGlobs);
  return {
    path,
    status: "deleted",
    risk,
    header: "",
    pieces: [{ text: stub, tokens: estimateTokens(stub), rank: risk, range: null, order: 0, expanded: false, core: null }],
    stub: true,
  };
}

function deletionStub(path: string, patch: string): string {
  const symbols = removedSymbols(patch);
  return symbols.length > 0 ? `deleted ${path}\n${symbols.join("\n")}\n` : `deleted ${path}\n`;
}

function removedSymbols(patch: string): string[] {
  const names: string[] = [];
  const seen: Record<string, true> = {};
  for (const line of patch.split("\n")) {
    if (line.charAt(0) !== "-" || line.startsWith("---")) continue;
    const m = DECL.exec(line.slice(1));
    if (!m) continue;
    const name = m[1]!;
    if (seen[name]) continue;
    seen[name] = true;
    names.push(name);
  }
  return names;
}

function pieceFromHunk(hunk: string, fileRiskScore: number, order: number): Piece {
  return {
    text: hunk,
    tokens: estimateTokens(hunk),
    rank: fileRiskScore + contentScore(hunk),
    range: hunkRange(hunk),
    order,
    expanded: false,
    core: null,
  };
}

function piecesFromGo(hunks: string[], source: string, fileRiskScore: number): Piece[] {
  return expandGoHunks(hunks, source).map(g => {
    if (!g.expanded) return pieceFromHunk(g.text, fileRiskScore, g.order);
    const core = g.cores.map((raw, j) => pieceFromHunk(raw, fileRiskScore, g.order + j));
    let rank = core[0]!.rank;
    for (let i = 1; i < core.length; i++) if (core[i]!.rank > rank) rank = core[i]!.rank;
    return {
      text: g.text,
      tokens: estimateTokens(g.text),
      rank,
      range: g.range,
      order: g.order,
      expanded: true,
      core,
    };
  });
}

function readHead(headTree: string, path: string, cache: Map<string, string | null>): string | null {
  const hit = cache.get(path);
  if (hit !== undefined) return hit;
  try {
    const text = readFileSync(join(headTree, path), "utf8");
    cache.set(path, text);
    return text;
  } catch {
    cache.set(path, null);
    return null;
  }
}

function hunkRange(hunk: string): [number, number] | null {
  const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(hunk);
  if (!m) return null;
  const start = Number(m[1]);
  const count = m[2] === undefined ? 1 : Number(m[2]);
  if (count <= 0) return [start, start];
  return [start, start + count - 1];
}

function applyPerFileCap(files: WorkFile[], cap: number, dropped: DroppedFile[]): void {
  if (cap <= 0) return;
  for (const f of files) {
    if (f.stub) continue;
    while (reconstructTokens(f) > cap) {
      if (collapseLowestIn(f)) continue;
      if (f.pieces.length > 1) dropLowest(f, dropped);
      else break;
    }
  }
}

function trimToBudget(files: WorkFile[], tokenBudget: number, dropped: DroppedFile[]): void {
  while (totalTokens(files) > tokenBudget) {
    if (collapseLowestAny(files)) continue;
    let best: { file: WorkFile; index: number } | null = null;
    for (const f of files) {
      for (let i = 0; i < f.pieces.length; i++) {
        if (best == null || cmpPiece(f.pieces[i]!, f.path, best.file.pieces[best.index]!, best.file.path) < 0) {
          best = { file: f, index: i };
        }
      }
    }
    if (best == null) break;
    const piece = best.file.pieces.splice(best.index, 1)[0]!;
    dropped.push(budgetDrop(best.file.path, piece));
  }
}

function collapseLowestAny(files: WorkFile[]): boolean {
  let best: { file: WorkFile; index: number } | null = null;
  for (const f of files) {
    for (let i = 0; i < f.pieces.length; i++) {
      if (!f.pieces[i]!.expanded) continue;
      if (best == null || cmpPiece(f.pieces[i]!, f.path, best.file.pieces[best.index]!, best.file.path) < 0) {
        best = { file: f, index: i };
      }
    }
  }
  if (best == null) return false;
  collapseAt(best.file, best.index);
  return true;
}

function collapseLowestIn(f: WorkFile): boolean {
  let idx = -1;
  for (let i = 0; i < f.pieces.length; i++) {
    if (!f.pieces[i]!.expanded) continue;
    if (idx < 0 || cmpPiece(f.pieces[i]!, f.path, f.pieces[idx]!, f.path) < 0) idx = i;
  }
  if (idx < 0) return false;
  collapseAt(f, idx);
  return true;
}

function collapseAt(f: WorkFile, index: number): void {
  const p = f.pieces[index]!;
  if (!p.expanded || p.core == null || p.core.length === 0) {
    p.expanded = false;
    return;
  }
  f.pieces.splice(index, 1, ...p.core);
}

function dropLowest(f: WorkFile, dropped: DroppedFile[]): void {
  let idx = 0;
  for (let i = 1; i < f.pieces.length; i++) {
    if (cmpPiece(f.pieces[i]!, f.path, f.pieces[idx]!, f.path) < 0) idx = i;
  }
  const piece = f.pieces.splice(idx, 1)[0]!;
  dropped.push(budgetDrop(f.path, piece));
}

function budgetDrop(path: string, piece: Piece): DroppedFile {
  return piece.range != null ? { path, reason: "budget", hunk: piece.range } : { path, reason: "budget" };
}

function cmpPiece(a: Piece, pathA: string, b: Piece, pathB: string): number {
  return a.rank - b.rank || b.tokens - a.tokens || pathA.localeCompare(pathB) || a.order - b.order;
}

function reconstruct(f: WorkFile): string {
  if (f.stub) return f.pieces[0]?.text ?? "";
  if (f.pieces.length === 0) return "";
  const ordered = [...f.pieces].sort((a, b) => a.order - b.order);
  return f.header + ordered.map(p => p.text).join("");
}

function reconstructTokens(f: WorkFile): number {
  return estimateTokens(reconstruct(f));
}

function totalTokens(files: WorkFile[]): number {
  let n = 0;
  for (const f of files) {
    if (f.pieces.length === 0) continue;
    n += reconstructTokens(f);
  }
  return n;
}

function fileStatus(text: string): FileStatus {
  if (/^deleted file mode /m.test(text)) return "deleted";
  if (/^new file mode /m.test(text)) return "added";
  if (/^rename from /m.test(text)) return "renamed";
  return "modified";
}

function isLockfile(path: string): boolean {
  const n = normalizeRepoPath(path);
  const slash = n.lastIndexOf("/");
  const base = slash >= 0 ? n.slice(slash + 1) : n;
  return LOCK_NAMES[base] === true;
}

function isBinary(path: string, text: string): boolean {
  if (/^GIT binary patch/m.test(text)) return true;
  if (/^Binary files /m.test(text)) return true;
  if (/^Binary file /m.test(text)) return true;
  if (/^@@/m.test(text)) return false;
  return BINARY_EXT.test(normalizeRepoPath(path));
}

function isGenerated(path: string, text: string, generatedGlobs: readonly string[]): boolean {
  if (matchesAny(path, generatedGlobs) || matchesAny(path, VENDORED_GLOBS)) return true;
  return /Code generated by .+|@generated\b/.test(text);
}

function splitHunks(text: string): { header: string; hunks: string[] } {
  const re = /^@@/gm;
  const starts: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) starts.push(m.index);
  if (starts.length === 0) return { header: text, hunks: [] };
  const hunks: string[] = [];
  for (let i = 0; i < starts.length; i++) {
    hunks.push(text.slice(starts[i], starts[i + 1] ?? text.length));
  }
  return { header: text.slice(0, starts[0]), hunks };
}

function hunkHasAddition(hunk: string): boolean {
  for (const line of hunk.split("\n")) {
    if (line.charAt(0) === "+") return true;
  }
  return false;
}

function contentScore(text: string): number {
  let s = 0;
  for (const sig of CONTENT_SIGNALS) {
    if (sig.re.test(text)) s += sig.score;
  }
  return s;
}

function fileRisk(path: string, patch: string, riskGlobs: RiskGlob[] | undefined): number {
  let risk = 1;
  const p = normalizeRepoPath(path);
  for (const s of PATH_SIGNALS) {
    if (s.re.test(p)) risk += s.score;
  }
  risk += contentScore(patch);
  if (riskGlobs) {
    for (const g of riskGlobs) {
      if (matchGlob(p, g.glob)) risk += g.risk;
    }
  }
  return risk;
}
