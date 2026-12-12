import { candidateId } from "../consolidate/candidates.ts";
import type { Candidate } from "../lib/types.ts";
import { splitUnifiedDiff } from "../prepare/diff.ts";
import { clip, firstLines, normalizeRepoPath } from "./candidate.ts";

export type DeadcodeHit = {
  file: string;
  line: number;
  name: string;
  evidence?: string;
};

type JsonFn = {
  Name?: string;
  name?: string;
  Position?: { File?: string; file?: string; Line?: number; line?: number };
  position?: { File?: string; file?: string; Line?: number; line?: number };
};

type JsonPkg = {
  Funcs?: JsonFn[];
  funcs?: JsonFn[];
};

export function parseDeadcodeJson(raw: unknown): DeadcodeHit[] {
  if (!Array.isArray(raw)) return [];
  const out: DeadcodeHit[] = [];
  for (const pkg of raw as JsonPkg[]) {
    for (const fn of pkg.Funcs ?? pkg.funcs ?? []) {
      const pos = fn.Position ?? fn.position ?? {};
      const file = pos.File ?? pos.file ?? "";
      const line = pos.Line ?? pos.line ?? 0;
      const name = fn.Name ?? fn.name ?? "";
      if (file.length === 0 || name.length === 0 || line < 1) continue;
      out.push({ file, line, name });
    }
  }
  return out;
}

const TEXT_RE = /^(.+):(\d+):(\d+):\s*unreachable func:\s*(.+)$/;

export function parseDeadcodeText(text: string): DeadcodeHit[] {
  const out: DeadcodeHit[] = [];
  for (const row of text.split("\n")) {
    const m = TEXT_RE.exec(row);
    if (!m) continue;
    const file = m[1] ?? "";
    const line = Number(m[2]);
    const name = (m[4] ?? "").trim();
    if (file.length === 0 || name.length === 0 || !Number.isFinite(line) || line < 1) continue;
    out.push({ file, line, name });
  }
  return out;
}

export function hitKey(h: Pick<DeadcodeHit, "file" | "name">): string {
  return `${h.file}\0${h.name}`;
}

/** Newly unreachable in head, defined in a file the PR changed. Identity is file+name (line shifts are not new). */
export function diffDeadcode(base: DeadcodeHit[], head: DeadcodeHit[], changedFiles: Set<string>): DeadcodeHit[] {
  const prior = new Set(base.map(hitKey));
  return head.filter(h => changedFiles.has(h.file) && !prior.has(hitKey(h)));
}

export function changedHeadFiles(patch: string): Set<string> {
  const files = new Set<string>();
  for (const f of splitUnifiedDiff(patch)) {
    if (f.path.length > 0) files.add(f.path);
  }
  return files;
}

export function locateDeadcodeFile(file: string, moduleDir: string, root: string): string {
  const n = normalizeRepoPath(file, root);
  if (moduleDir === ".") return n;
  if (n === moduleDir || n.startsWith(`${moduleDir}/`)) return n;
  return normalizeRepoPath(`${moduleDir}/${n}`, root);
}

const NAME_CAP = 15;

/** One LOW hygiene candidate per changed file; names capped at 15. */
export function deadcodeCandidates(hits: DeadcodeHit[]): Candidate[] {
  const byFile = new Map<string, DeadcodeHit[]>();
  for (const h of hits) {
    const list = byFile.get(h.file);
    if (list) list.push(h);
    else byFile.set(h.file, [h]);
  }
  const out: Candidate[] = [];
  for (const [file, list] of byFile) {
    list.sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
    const first = list[0]!;
    const shown = list.slice(0, NAME_CAP);
    const extra = list.length - shown.length;
    const names = shown.map(h => `${h.name} (${h.line})`).join(", ");
    const more = extra > 0 ? `, +${extra} more` : "";
    const title = clip(`Unreachable functions in ${file}`, 120);
    const problem = clip(
      `${list.length} function(s) newly unreachable from production mains: ${names}${more}.`,
      800,
    );
    const evidence = clip(firstLines(first.evidence ?? "", 1), 400);
    const fix = clip(`Remove unreachable functions in ${file} or wire them into a production caller.`, 600);
    const agent_prompt = clip(
      `In ${file}, these functions are newly unreachable from production mains: ${names}${more}. Delete them or connect them to a live caller.`,
      800,
    );
    out.push({
      id: candidateId("static", "deadcode", file, first.line, title),
      severity: "LOW",
      category: "hygiene",
      confidence: "high",
      file,
      line: first.line,
      title,
      problem,
      evidence,
      fix,
      agent_prompt,
      source: "static",
      lane: "static",
      origin: "deadcode",
    });
  }
  return out;
}
