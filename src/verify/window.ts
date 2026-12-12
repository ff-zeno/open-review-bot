import { isAbsolute, relative, resolve } from "node:path";
import { listGoFuncs } from "../compress/goexpand.ts";

export const WINDOW_RADIUS = 20;
export const MAX_WINDOW_LINES = 120;

const TOPLEVEL = /^(func |type |const |var )/;

function clipRange(start: number, end: number, center: number, n: number): { start: number; end: number } {
  let lo = Math.max(1, start);
  let hi = Math.min(n, Math.max(lo, end));
  if (hi - lo + 1 <= MAX_WINDOW_LINES) return { start: lo, end: hi };
  lo = Math.max(lo, center - Math.floor(MAX_WINDOW_LINES / 2));
  hi = Math.min(n, lo + MAX_WINDOW_LINES - 1);
  if (center > hi) {
    hi = Math.min(n, center + 10);
    lo = Math.max(1, hi - MAX_WINDOW_LINES + 1);
  }
  if (center < lo) {
    lo = Math.max(1, center - 10);
    hi = Math.min(n, lo + MAX_WINDOW_LINES - 1);
  }
  return { start: lo, end: hi };
}

/** 1-based inclusive range of the enclosing Go func (listGoFuncs) or top-level decl. */
export function enclosingRange(lines: string[], center: number, source?: string): { start: number; end: number } {
  const n = Math.max(lines.length, 1);
  const c = Math.min(Math.max(center, 1), n);
  const src = source ?? lines.join("\n");
  const fn = listGoFuncs(src).find(s => s.start <= c && c <= s.end);
  if (fn) return clipRange(fn.start, fn.end, c, n);
  let start = Math.max(1, c - WINDOW_RADIUS);
  let end = Math.min(n, c + WINDOW_RADIUS);
  for (let i = c - 1; i >= 0; i--) {
    if (TOPLEVEL.test(lines[i]!)) {
      start = i + 1;
      break;
    }
  }
  for (let i = c; i < lines.length; i++) {
    if (i + 1 !== start && TOPLEVEL.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  return clipRange(start, end, c, n);
}

export function candidateRels(file: string): string[] {
  const rel = file.replaceAll("\\", "/").replace(/^\.\//, "");
  if (rel.startsWith("tree/")) return [rel, rel.slice(5)];
  return [rel];
}

export function safeHeadPath(headDir: string, file: string): { path: string } | { error: string } {
  const rel = file.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!rel) return { error: "empty path" };
  if (rel.startsWith("/") || /^[a-zA-Z]:/.test(rel) || rel.split("/").includes("..")) {
    return { error: `unsafe path: ${file}` };
  }
  const head = resolve(headDir);
  const full = resolve(head, rel);
  const out = relative(head, full);
  if (out.startsWith("..") || isAbsolute(out)) return { error: `path escapes head: ${file}` };
  return { path: full };
}

export function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** First 1-based line whose trimmed text contains the first real evidence line. */
export function findQuoteLine(lines: string[], evidence: string): number | null {
  const quote = evidence
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(s => s.length > 0 && !s.startsWith("```"));
  const first = quote[0];
  if (!first) return null;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i]!;
    if (ln.includes(first) || ln.trim() === first) return i + 1;
  }
  return null;
}

export function formatWindow(file: string, lines: string[], start: number, cited: number | null): string {
  if (lines.length === 0) return `# ${file} (empty)`;
  const end = start + lines.length - 1;
  const width = String(end).length;
  const body = lines.map((ln, i) => {
    const n = start + i;
    const mark = cited != null && n === cited ? ">>" : "  ";
    return `${mark} ${String(n).padStart(width)}|${ln}`;
  });
  return `# ${file} lines ${start}-${end}\n${body.join("\n")}`;
}

function sliceAround(lines: string[], center: number, radius: number): { start: number; slice: string[] } {
  const lo = Math.max(1, center - radius);
  const hi = Math.min(lines.length, center + radius);
  return { start: lo, slice: lines.slice(lo - 1, hi) };
}

export function buildWindow(
  file: string,
  text: string,
  line: number | null,
  evidence: string,
): { window: string; error?: string } {
  const lines = splitLines(text);
  const cited = line != null && Number.isInteger(line) && line > 0 ? line : null;
  const quoteAt = findQuoteLine(lines, evidence);

  if (lines.length === 0) {
    return { window: formatWindow(file, [], 1, cited), error: "empty file" };
  }

  let center = cited;
  let error: string | undefined;
  if (center == null) {
    if (quoteAt != null) center = quoteAt;
    else {
      error = "no cited line and evidence quote not found";
      center = 1;
    }
  } else if (center > lines.length) {
    error = `cited line ${center} past end of file (${lines.length} lines)`;
    center = lines.length;
  }

  const enc = enclosingRange(lines, center, text);
  const main = { start: enc.start, slice: lines.slice(enc.start - 1, enc.end) };
  const parts = [formatWindow(file, main.slice, main.start, cited ?? center)];

  if (quoteAt != null && (quoteAt < main.start || quoteAt > main.start + main.slice.length - 1)) {
    const extra = sliceAround(lines, quoteAt, 5);
    parts.push(`# evidence quote at line ${quoteAt}\n${formatWindow(file, extra.slice, extra.start, quoteAt)}`);
  }

  return error ? { window: parts.join("\n\n"), error } : { window: parts.join("\n\n") };
}

export async function loadCodeWindow(
  headDir: string,
  file: string,
  line: number | null,
  evidence: string,
): Promise<{ window: string; error?: string }> {
  for (const rel of candidateRels(file)) {
    const safe = safeHeadPath(headDir, rel);
    if ("error" in safe) continue;
    const handle = Bun.file(safe.path);
    if (!(await handle.exists())) continue;
    return buildWindow(file, await handle.text(), line, evidence);
  }
  const first = candidateRels(file)[0] ?? file;
  const unsafe = safeHeadPath(headDir, first);
  if ("error" in unsafe) return { window: "", error: unsafe.error };
  return { window: "", error: `cannot read ${file}` };
}
