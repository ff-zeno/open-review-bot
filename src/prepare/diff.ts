import type { DiffHunks } from "../lib/types.ts";
import { runGit } from "./mirror.ts";

export interface ChangedFile {
  path: string;
  status: string;
  added: number;
  deleted: number;
}

export interface DiffFile {
  path: string;
  text: string;
}

function unquoteGitPath(raw: string): string {
  let s = raw.trim();
  if (s.startsWith("\"") && s.endsWith("\"") && s.length >= 2) {
    s = s.slice(1, -1).replaceAll("\\t", "\t").replaceAll("\\n", "\n").replaceAll("\\\"", "\"").replaceAll("\\\\", "\\");
  }
  if (s.startsWith("a/") || s.startsWith("b/")) s = s.slice(2);
  return s;
}

export function splitUnifiedDiff(patch: string): DiffFile[] {
  if (patch.length === 0) return [];
  const starts: number[] = [];
  const re = /^diff --git /gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(patch))) starts.push(m.index);
  const files: DiffFile[] = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i]!;
    const end = starts[i + 1] ?? patch.length;
    const text = patch.slice(start, end);
    files.push({ path: diffPath(text), text });
  }
  return files;
}

function diffPath(text: string): string {
  const plus = /^[+][+][+] (.+)$/m.exec(text);
  if (plus) {
    const p = unquoteGitPath(plus[1]!);
    if (p !== "/dev/null") return p;
  }
  const git = /^diff --git (.+) (.+)$/m.exec(text);
  if (git) return unquoteGitPath(git[2]!);
  const minus = /^--- (.+)$/m.exec(text);
  if (minus) {
    const p = unquoteGitPath(minus[1]!);
    if (p !== "/dev/null") return p;
  }
  return "";
}

export function parseDiffHunks(patch: string): DiffHunks {
  const out: DiffHunks = {};
  for (const f of splitUnifiedDiff(patch)) {
    if (f.path.length === 0) continue;
    const ranges: Array<[number, number]> = [];
    const hunkRe = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm;
    let m: RegExpExecArray | null;
    while ((m = hunkRe.exec(f.text))) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      if (start === 0 || count === 0) continue;
      ranges.push([start, start + count - 1]);
    }
    if (ranges.length > 0) out[f.path] = ranges;
  }
  return out;
}

/** Head-side line numbers of `+` lines (not hunk context) per file. */
export function parseAddedLines(patch: string): Record<string, Set<number>> {
  const out: Record<string, Set<number>> = {};
  for (const f of splitUnifiedDiff(patch)) {
    if (f.path.length === 0) continue;
    const added = new Set<number>();
    let head = 0;
    let inHunk = false;
    for (const raw of f.text.split("\n")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(raw);
      if (m) {
        head = Number(m[1]);
        inHunk = true;
        continue;
      }
      if (!inHunk) continue;
      const ch = raw.charAt(0);
      if (ch === "\\") continue;
      if (ch === "+") {
        if (head > 0) added.add(head);
        head++;
        continue;
      }
      if (ch === "-") continue;
      head++;
    }
    if (added.size > 0) out[f.path] = added;
  }
  return out;
}

export function filterPatchByPaths(patch: string, keep: (path: string) => boolean): string {
  const kept = splitUnifiedDiff(patch).filter(f => keep(f.path));
  return kept.map(f => f.text).join("");
}

export function parseNameStatus(text: string): { path: string; status: string }[] {
  const rows: { path: string; status: string }[] = [];
  for (const line of text.split("\n")) {
    if (line.length === 0) continue;
    const parts = line.split("\t");
    const st = parts[0] ?? "";
    const code = st[0] ?? "";
    if ((code === "R" || code === "C") && parts.length >= 3) {
      rows.push({ path: parts[2]!, status: st });
    } else if (parts.length >= 2) {
      rows.push({ path: parts[1]!, status: st });
    }
  }
  return rows;
}

export function parseNumstat(text: string): { path: string; added: number; deleted: number }[] {
  const rows: { path: string; added: number; deleted: number }[] = [];
  for (const line of text.split("\n")) {
    if (line.length === 0) continue;
    const tab1 = line.indexOf("\t");
    const tab2 = line.indexOf("\t", tab1 + 1);
    if (tab1 < 0 || tab2 < 0) continue;
    const a = line.slice(0, tab1);
    const d = line.slice(tab1 + 1, tab2);
    let path = line.slice(tab2 + 1);
    const brace = path.indexOf(" => ");
    if (brace >= 0) {
      path = path.slice(brace + 4).replace(/}$/, "");
    }
    rows.push({
      path,
      added: a === "-" ? 0 : Number(a),
      deleted: d === "-" ? 0 : Number(d),
    });
  }
  return rows;
}

export function combineChangedFiles(
  nameStatus: string,
  numstat: string,
): ChangedFile[] {
  const statusRows = parseNameStatus(nameStatus);
  const numRows = parseNumstat(numstat);
  const byPath = new Map<string, { added: number; deleted: number }>();
  for (const n of numRows) byPath.set(n.path, { added: n.added, deleted: n.deleted });
  const files: ChangedFile[] = [];
  for (let i = 0; i < statusRows.length; i++) {
    const s = statusRows[i]!;
    const n = byPath.get(s.path) ?? (numRows[i] ? { added: numRows[i]!.added, deleted: numRows[i]!.deleted } : { added: 0, deleted: 0 });
    files.push({ path: s.path, status: s.status, added: n.added, deleted: n.deleted });
  }
  return files;
}

export async function collectDiff(
  gitDir: string,
  baseSha: string,
  headSha: string,
): Promise<{ files: ChangedFile[]; patch: string; hunks: DiffHunks }> {
  const [st, ns, patchRes] = await Promise.all([
    runGit(["diff", "--name-status", "--find-renames", baseSha, headSha], { cwd: gitDir }),
    runGit(["diff", "--numstat", "--find-renames", baseSha, headSha], { cwd: gitDir }),
    runGit(["diff", "--no-color", "--find-renames", baseSha, headSha], { cwd: gitDir }),
  ]);
  const patch = patchRes.stdout;
  return { files: combineChangedFiles(st.stdout, ns.stdout), patch, hunks: parseDiffHunks(patch) };
}

export async function showHeadFile(gitDir: string, headSha: string, path: string): Promise<string | null> {
  const sizeRes = await runGit(["cat-file", "-s", `${headSha}:${path}`], { cwd: gitDir, allowFail: true });
  if (sizeRes.code !== 0) return null;
  const size = Number(sizeRes.stdout.trim());
  if (!Number.isFinite(size) || size < 0) return null;
  const r = await runGit(["show", `${headSha}:${path}`], { cwd: gitDir, allowFail: true });
  if (r.code !== 0) return null;
  if (r.stdout.includes("\0")) return null;
  return r.stdout;
}
