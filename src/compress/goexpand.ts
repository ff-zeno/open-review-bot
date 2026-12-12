// Enclosing-declaration expansion for Go hunks: when a hunk sits inside a
// top-level func, widen context to that func body (head-tree lines). Extra
// context is trimmed before any hunk is dropped.

export type GoFuncSpan = { start: number; end: number };

export type ExpandedGroup = {
  text: string;
  expanded: boolean;
  cores: string[];
  range: [number, number] | null;
  order: number;
};

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

type Op = { kind: " " | "+" | "-"; text: string };

type ParsedHunk = {
  raw: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  ops: Op[];
  plus: number[];
  index: number;
};

export function listGoFuncs(source: string): GoFuncSpan[] {
  const spans: GoFuncSpan[] = [];
  const n = source.length;
  let i = 0;
  let line = 1;
  let lineStart = 0;

  while (i < n) {
    skipTrivia();
    if (i >= n) break;
    if (atCol0() && startsIdent(source, i, "func")) {
      const startLine = line;
      i += 4;
      const open = findBodyOpen();
      if (open < 0) continue;
      const end = matchBrace(open);
      if (end.line >= startLine) spans.push({ start: startLine, end: end.line });
      i = end.index + 1;
      line = end.line;
      continue;
    }
    const c = source.charCodeAt(i);
    if (c === 10) {
      line++;
      lineStart = i + 1;
    }
    i++;
  }
  return spans;

  function atCol0(): boolean {
    for (let k = lineStart; k < i; k++) {
      const c = source.charCodeAt(k);
      if (c !== 32 && c !== 9) return false;
    }
    return true;
  }

  function skipTrivia(): void {
    while (i < n) {
      const c = source.charCodeAt(i);
      if (c === 32 || c === 9 || c === 13) {
        i++;
        continue;
      }
      if (c === 10) {
        line++;
        lineStart = i + 1;
        i++;
        continue;
      }
      if (c === 47 && source.charCodeAt(i + 1) === 47) {
        i += 2;
        while (i < n && source.charCodeAt(i) !== 10) i++;
        continue;
      }
      if (c === 47 && source.charCodeAt(i + 1) === 42) {
        i += 2;
        while (i < n - 1 && !(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)) {
          if (source.charCodeAt(i) === 10) {
            line++;
            lineStart = i + 1;
          }
          i++;
        }
        i += 2;
        continue;
      }
      break;
    }
  }

  function findBodyOpen(): number {
    let paren = 0;
    let bracket = 0;
    while (i < n) {
      skipTrivia();
      if (i >= n) return -1;
      const c = source.charCodeAt(i);
      if (c === 34 || c === 96 || c === 39) {
        const skipped = skipString(source, i);
        i = skipped.index;
        line += skipped.newlines;
        if (skipped.lastNl >= 0) lineStart = skipped.lastNl + 1;
        continue;
      }
      if (c === 40) paren++;
      else if (c === 41 && paren > 0) paren--;
      else if (c === 91) bracket++;
      else if (c === 93 && bracket > 0) bracket--;
      else if (c === 123 && paren === 0 && bracket === 0) return i;
      else if (c === 10) {
        line++;
        lineStart = i + 1;
      }
      i++;
    }
    return -1;
  }

  function matchBrace(open: number): { index: number; line: number } {
    let depth = 0;
    let li = line;
    let j = open;
    while (j < n) {
      const c = source.charCodeAt(j);
      if (c === 34 || c === 96 || c === 39) {
        const skipped = skipString(source, j);
        j = skipped.index;
        li += skipped.newlines;
        continue;
      }
      if (c === 47 && source.charCodeAt(j + 1) === 47) {
        j += 2;
        while (j < n && source.charCodeAt(j) !== 10) j++;
        continue;
      }
      if (c === 47 && source.charCodeAt(j + 1) === 42) {
        j += 2;
        while (j < n - 1 && !(source.charCodeAt(j) === 42 && source.charCodeAt(j + 1) === 47)) {
          if (source.charCodeAt(j) === 10) li++;
          j++;
        }
        j += 2;
        continue;
      }
      if (c === 10) li++;
      if (c === 123) depth++;
      else if (c === 125) {
        depth--;
        if (depth === 0) return { index: j, line: li };
      }
      j++;
    }
    return { index: n - 1, line: li };
  }
}

function startsIdent(source: string, i: number, word: string): boolean {
  if (!source.startsWith(word, i)) return false;
  const next = source.charCodeAt(i + word.length);
  if (next >= 65 && next <= 90) return false;
  if (next >= 97 && next <= 122) return false;
  if (next >= 48 && next <= 57) return false;
  if (next === 95) return false;
  return true;
}

function skipString(source: string, i: number): { index: number; newlines: number; lastNl: number } {
  const quote = source.charCodeAt(i);
  let j = i + 1;
  let newlines = 0;
  let lastNl = -1;
  if (quote === 96) {
    while (j < source.length && source.charCodeAt(j) !== 96) {
      if (source.charCodeAt(j) === 10) {
        newlines++;
        lastNl = j;
      }
      j++;
    }
    return { index: Math.min(j + 1, source.length), newlines, lastNl };
  }
  while (j < source.length) {
    const c = source.charCodeAt(j);
    if (c === 92) {
      j += 2;
      continue;
    }
    if (c === quote) return { index: j + 1, newlines: 0, lastNl: -1 };
    if (c === 10) return { index: j, newlines: 0, lastNl: -1 };
    j++;
  }
  return { index: j, newlines: 0, lastNl: -1 };
}

export function expandGoHunks(hunks: string[], source: string): ExpandedGroup[] {
  const funcs = listGoFuncs(source);
  if (funcs.length === 0) return unexpanded(hunks);
  const parsed: ParsedHunk[] = [];
  for (let i = 0; i < hunks.length; i++) {
    const p = parseHunk(hunks[i]!, i);
    if (p) parsed.push(p);
    else return unexpanded(hunks);
  }
  const groups = new Map<number, ParsedHunk[]>();
  const leftover: ParsedHunk[] = [];
  for (const h of parsed) {
    const fn = funcForHunk(h, funcs);
    if (fn == null) leftover.push(h);
    else {
      const list = groups.get(fn.start) ?? [];
      list.push(h);
      groups.set(fn.start, list);
    }
  }
  const out: ExpandedGroup[] = [];
  const fnByStart = new Map(funcs.map(f => [f.start, f]));
  const expandedStarts = [...groups.keys()].sort((a, b) => a - b);
  for (const start of expandedStarts) {
    const fn = fnByStart.get(start)!;
    const members = groups.get(start)!;
    const extra = hasExtraContext(fn, members);
    if (!extra) {
      for (const h of members) out.push(single(h));
      continue;
    }
    const head = splitLines(source);
    out.push({
      text: renderFunc(fn, members, head),
      expanded: true,
      cores: members.map(h => h.raw),
      range: [fn.start, fn.end],
      order: members[0]!.index,
    });
  }
  for (const h of leftover) out.push(single(h));
  out.sort((a, b) => a.order - b.order);
  return out;
}

function unexpanded(hunks: string[]): ExpandedGroup[] {
  return hunks.map((raw, order) => ({
    text: raw,
    expanded: false,
    cores: [raw],
    range: hunkRange(raw),
    order,
  }));
}

function single(h: ParsedHunk): ExpandedGroup {
  return { text: h.raw, expanded: false, cores: [h.raw], range: hunkRange(h.raw), order: h.index };
}

function hunkRange(hunk: string): [number, number] | null {
  const m = HUNK_RE.exec(hunk);
  if (!m) return null;
  const start = Number(m[3]);
  const count = m[4] === undefined ? 1 : Number(m[4]);
  if (count <= 0) return [start, start];
  return [start, start + count - 1];
}

function parseHunk(raw: string, index: number): ParsedHunk | null {
  const nl = raw.indexOf("\n");
  const header = nl < 0 ? raw : raw.slice(0, nl);
  const m = HUNK_RE.exec(header);
  if (!m) return null;
  const oldStart = Number(m[1]);
  const oldCount = m[2] === undefined ? 1 : Number(m[2]);
  const newStart = Number(m[3]);
  const newCount = m[4] === undefined ? 1 : Number(m[4]);
  const ops: Op[] = [];
  const plus: number[] = [];
  let newLine = newStart;
  const body = nl < 0 ? "" : raw.slice(nl + 1);
  for (const line of body.split("\n")) {
    if (line.length === 0) continue;
    if (line.startsWith("\\")) continue;
    const kind = line.charAt(0);
    if (kind !== " " && kind !== "+" && kind !== "-") continue;
    const text = line.slice(1);
    ops.push({ kind, text });
    if (kind === "+") plus.push(newLine);
    if (kind === "+" || kind === " ") newLine++;
  }
  return { raw, oldStart, oldCount, newStart, newCount, ops, plus, index };
}

function funcForHunk(h: ParsedHunk, funcs: GoFuncSpan[]): GoFuncSpan | null {
  const lines = h.plus.length > 0 ? h.plus : [h.newStart];
  let found: GoFuncSpan | null = null;
  for (const line of lines) {
    const fn = enclosing(funcs, line);
    if (fn == null) return null;
    if (found == null) found = fn;
    else if (found.start !== fn.start) return null;
  }
  return found;
}

function enclosing(funcs: GoFuncSpan[], line: number): GoFuncSpan | null {
  let best: GoFuncSpan | null = null;
  for (const f of funcs) {
    if (f.start > line) break;
    if (line <= f.end) best = f;
  }
  return best;
}

function hasExtraContext(fn: GoFuncSpan, hunks: ParsedHunk[]): boolean {
  for (let line = fn.start; line <= fn.end; line++) {
    let covered = false;
    for (const h of hunks) {
      if (h.newCount <= 0) continue;
      if (line >= h.newStart && line <= h.newStart + h.newCount - 1) {
        covered = true;
        break;
      }
    }
    if (!covered) return true;
  }
  return false;
}

function splitLines(source: string): string[] {
  const lines = source.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function renderFunc(fn: GoFuncSpan, hunks: ParsedHunk[], head: string[]): string {
  const prefix = new Map<number, "+" | " ">();
  const delsBefore = new Map<number, string[]>();
  for (const h of hunks) {
    let newLine = h.newStart;
    let pending: string[] = [];
    for (const op of h.ops) {
      if (op.kind === "-") {
        pending.push(op.text);
        continue;
      }
      if (pending.length > 0) {
        const list = delsBefore.get(newLine) ?? [];
        list.push(...pending);
        delsBefore.set(newLine, list);
        pending = [];
      }
      if (newLine >= fn.start && newLine <= fn.end) prefix.set(newLine, op.kind);
      newLine++;
    }
    if (pending.length > 0) {
      const list = delsBefore.get(newLine) ?? [];
      list.push(...pending);
      delsBefore.set(newLine, list);
    }
  }

  const body: string[] = [];
  let oldCount = 0;
  let newCount = 0;
  for (let line = fn.start; line <= fn.end; line++) {
    const dels = delsBefore.get(line);
    if (dels) {
      for (const d of dels) {
        body.push(`-${d}`);
        oldCount++;
      }
    }
    const p = prefix.get(line) ?? " ";
    body.push(`${p}${head[line - 1] ?? ""}`);
    newCount++;
    if (p !== "+") oldCount++;
  }
  const trailing = delsBefore.get(fn.end + 1);
  if (trailing) {
    for (const d of trailing) {
      body.push(`-${d}`);
      oldCount++;
    }
  }
  const oldStart = oldLineAt(fn.start, hunks);
  return `@@ -${oldStart},${oldCount} +${fn.start},${newCount} @@\n${body.join("\n")}\n`;
}

function oldLineAt(newLine: number, hunks: ParsedHunk[]): number {
  const sorted = [...hunks].sort((a, b) => a.newStart - b.newStart);
  if (sorted.length === 0) return newLine;
  const first = sorted[0]!;
  if (newLine < first.newStart) return first.oldStart - (first.newStart - newLine);
  let last = first;
  for (const h of sorted) {
    if (h.newStart > newLine) break;
    last = h;
    const newEnd = h.newCount <= 0 ? h.newStart : h.newStart + h.newCount - 1;
    if (newLine <= newEnd) {
      let nl = h.newStart;
      let ol = h.oldStart;
      for (const op of h.ops) {
        if (op.kind === "-") {
          if (nl === newLine) return ol;
          ol++;
          continue;
        }
        if (nl === newLine) return ol;
        if (op.kind === " ") ol++;
        nl++;
      }
      return ol;
    }
  }
  const lastNewEnd = last.newCount <= 0 ? last.newStart : last.newStart + last.newCount - 1;
  const lastOldEnd = last.oldCount <= 0 ? last.oldStart : last.oldStart + last.oldCount - 1;
  return lastOldEnd + (newLine - lastNewEnd);
}
