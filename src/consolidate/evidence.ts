import type { Candidate, EvidenceCheck } from "../lib/types.ts";

/** Cited line within this distance of a hit is `ok`; farther is `moved`. */
const NEAR = 3;
/** Prefer a hit in this window around the cited line before taking the whole file. */
const WINDOW = 12;

export interface EvidenceResult {
  check: EvidenceCheck;
  line: number | null;
  /** Original file text covering the match; set when check is ok or moved. */
  evidence?: string;
}

export function checkEvidence(
  c: Candidate,
  headText: string | null,
): EvidenceResult {
  const quote = quoteLines(c.evidence);
  if (quote.length === 0) return { check: "absent", line: c.line };
  if (headText == null) return { check: "failed", line: c.line };

  const fileLines = headText.split(/\r?\n/);
  const hit = findQuote(fileLines, quote, c.line);
  if (!hit) return { check: "failed", line: c.line };

  const evidence = fileLines.slice(hit.start - 1, hit.end).join("\n");
  const near = c.line != null && distance(hit.start, hit.end - hit.start + 1, c.line) <= NEAR;
  return {
    check: near ? "ok" : "moved",
    line: hit.start,
    evidence,
  };
}

interface Hit {
  start: number;
  end: number;
}

function findQuote(fileLines: string[], quoteRaw: string[], cited: number | null): Hit | null {
  const hits: Hit[] = [];
  for (const quote of quoteVariants(quoteRaw)) {
    const perLine = perLineHits(fileLines, quote);
    hits.push(...(perLine.length > 0 ? perLine : foldedHits(fileLines, quote)));
  }
  if (hits.length === 0) {
    for (const quote of quoteVariants(quoteRaw)) hits.push(...singleLineHits(fileLines, quote));
  }
  if (hits.length === 0) return null;
  return pickHit(hits, cited);
}

function quoteLines(evidence: string): string[] {
  const lines = evidence.split(/\r?\n/);
  let lo = 0;
  let hi = lines.length;
  while (lo < hi && lines[lo]!.trim() === "") lo++;
  while (hi > lo && lines[hi - 1]!.trim() === "") hi--;
  return lines.slice(lo, hi);
}

/** Split comma-concatenated unified-diff lines (`+foo,+bar`). */
function explodeConcatDiff(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const parts = line.split(/,(?=[+\-])/);
    if (parts.length > 1) out.push(...parts);
    else out.push(line);
  }
  return out;
}

function quoteVariants(raw: string[]): string[][] {
  const exploded = explodeConcatDiff(raw);
  const variants: string[][] = [stripDiffPrefix(exploded)];
  const added = exploded.filter(l => l.startsWith("+")).map(l => l.slice(1));
  if (added.some(l => fold(l).length > 0)) variants.push(added);
  const kept = exploded.filter(l => !l.startsWith("-")).map(l => (l.startsWith("+") ? l.slice(1) : l));
  if (kept.some(l => fold(l).length > 0)) variants.push(kept);
  return variants;
}

/** Unified-diff quotes: every nonempty line starts with `+`. */
function stripDiffPrefix(lines: string[]): string[] {
  const nonempty = lines.filter(l => l.trim() !== "");
  if (nonempty.length === 0 || nonempty.some(l => !l.startsWith("+"))) return lines;
  return lines.map(l => (l.startsWith("+") ? l.slice(1) : l));
}

const MIN_SINGLE = 20;

function singleLineHits(fileLines: string[], quote: string[]): Hit[] {
  const out: Hit[] = [];
  for (const q of quote) {
    const n = fold(q.startsWith("+") || q.startsWith("-") ? q.slice(1) : q);
    if (n.length < MIN_SINGLE) continue;
    for (let i = 0; i < fileLines.length; i++) {
      const line = fold(fileLines[i]!);
      if (line.length >= MIN_SINGLE && (line === n || line.includes(n) || n.includes(line))) {
        out.push({ start: i + 1, end: i + 1 });
      }
    }
  }
  return out;
}

/** YAML/JSON-tolerant fold: drop quotes, squeeze space around `:`/`,`, collapse remaining whitespace. */
function fold(s: string): string {
  return foldMapped(s, Array.from(s, () => 0)).text;
}

function foldMapped(s: string, lineOf: number[]): { text: string; map: number[] } {
  const tmp: string[] = [];
  const tmpMap: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "'" || ch === '"' || ch === "`") continue;
    tmp.push(ch);
    tmpMap.push(lineOf[i] ?? 0);
  }
  const squeezed: { ch: string; line: number }[] = [];
  let i = 0;
  while (i < tmp.length) {
    const ch = tmp[i]!;
    if (ch === "," || ch === ":") {
      while (squeezed.length > 0 && /\s/.test(squeezed[squeezed.length - 1]!.ch)) squeezed.pop();
      squeezed.push({ ch, line: tmpMap[i]! });
      i++;
      while (i < tmp.length && /\s/.test(tmp[i]!)) i++;
      continue;
    }
    squeezed.push({ ch, line: tmpMap[i]! });
    i++;
  }
  let text = "";
  const map: number[] = [];
  let lastWs = true;
  for (const { ch, line } of squeezed) {
    if (/\s/.test(ch)) {
      if (lastWs) continue;
      lastWs = true;
      text += " ";
      map.push(line);
      continue;
    }
    lastWs = false;
    text += ch;
    map.push(line);
  }
  while (text.endsWith(" ")) {
    text = text.slice(0, -1);
    map.pop();
  }
  return { text, map };
}

function perLineHits(fileLines: string[], quote: string[]): Hit[] {
  const q = quote.map(fold);
  const out: Hit[] = [];
  const max = fileLines.length - quote.length;
  for (let i = 0; i <= max; i++) {
    if (matchesAt(fileLines, q, i)) out.push({ start: i + 1, end: i + quote.length });
  }
  return out;
}

function matchesAt(fileLines: string[], quote: string[], start: number): boolean {
  for (let k = 0; k < quote.length; k++) {
    const q = quote[k]!;
    const line = fold(fileLines[start + k]!);
    if (q === "") {
      if (line !== "") return false;
      continue;
    }
    if (line !== q && !line.includes(q)) return false;
  }
  return true;
}

/** Line-wrap-insensitive: quote as a substring of the whitespace-collapsed file. */
function foldedHits(fileLines: string[], quote: string[]): Hit[] {
  const needle = fold(quote.join("\n"));
  if (!needle) return [];
  let raw = "";
  const rawMap: number[] = [];
  for (let i = 0; i < fileLines.length; i++) {
    if (i > 0) {
      raw += "\n";
      rawMap.push(i + 1);
    }
    for (const ch of fileLines[i]!) {
      raw += ch;
      rawMap.push(i + 1);
    }
  }
  const { text: hay, map } = foldMapped(raw, rawMap);
  const out: Hit[] = [];
  let from = 0;
  while (from <= hay.length - needle.length) {
    const at = hay.indexOf(needle, from);
    if (at < 0) break;
    const start = map[at];
    const end = map[at + needle.length - 1];
    if (start != null && end != null) out.push({ start, end });
    from = at + 1;
  }
  return out;
}

function pickHit(hits: Hit[], cited: number | null): Hit {
  const nearby = cited == null ? [] : hits.filter(h => distance(h.start, h.end - h.start + 1, cited) <= WINDOW);
  const pool = nearby.length > 0 ? nearby : hits;
  let best = pool[0]!;
  let bestD = cited == null ? best.start : distance(best.start, best.end - best.start + 1, cited);
  for (let i = 1; i < pool.length; i++) {
    const h = pool[i]!;
    const d = cited == null ? h.start : distance(h.start, h.end - h.start + 1, cited);
    if (d < bestD || (d === bestD && h.start < best.start)) {
      best = h;
      bestD = d;
    }
  }
  return best;
}

function distance(start: number, len: number, cited: number): number {
  const end = start + len - 1;
  if (cited >= start && cited <= end) return 0;
  return Math.min(Math.abs(start - cited), Math.abs(end - cited));
}
