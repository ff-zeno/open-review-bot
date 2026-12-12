import type { Category, LaneFinding, LaneResult } from "../lib/types.ts";
import { LANE_CATEGORY } from "./lanes.ts";
import { MAX_FINDINGS_PER_PASS, type ParsedFinder } from "./types.ts";

const SEVERITY: Record<string, LaneFinding["severity"]> = {
  CRITICAL: "CRITICAL",
  HIGH: "HIGH",
  MEDIUM: "MEDIUM",
  LOW: "LOW",
  NIT: "NIT",
};

const CATEGORY: Record<string, Category> = {
  security: "security",
  correctness: "correctness",
  runtime: "runtime",
  contracts: "contracts",
  tests: "tests",
  hygiene: "hygiene",
  docs: "docs",
  data: "data",
  deploy: "deploy",
};

const CONFIDENCE: Record<string, LaneFinding["confidence"]> = {
  high: "high",
  medium: "medium",
  low: "low",
};

const LIMITS = {
  title: 120,
  problem: 800,
  evidence: 400,
  fix: 600,
  agent_prompt: 800,
} as const;

const RANK: Record<LaneFinding["severity"], number> = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
  NIT: 4,
};

function tryParseJson(text: string): unknown | undefined {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

const CONTROL_ESCAPE: Record<string, string> = { "\t": "\\t", "\n": "\\n", "\r": "\\r", "\b": "\\b", "\f": "\\f" };

/**
 * First balanced JSON value in `text`. Models quote diff evidence verbatim, so raw tabs and newlines inside strings
 * are escaped; text after the value closes (a stray bracket, prose) is ignored.
 */
function sliceJsonValue(text: string): unknown | undefined {
  const startArr = text.indexOf("[");
  const startObj = text.indexOf("{");
  let start = -1;
  if (startArr >= 0 && (startObj < 0 || startArr < startObj)) start = startArr;
  else if (startObj >= 0) start = startObj;
  if (start < 0) return undefined;
  let out = "";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      else if (c < " ") {
        out += CONTROL_ESCAPE[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
        continue;
      }
    } else if (c === '"') inString = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return tryParseJson(out + c);
    }
    out += c;
  }
  return undefined;
}

function clip(s: string, n: number): { text: string; clipped: boolean } {
  if (s.length <= n) return { text: s, clipped: false };
  return { text: s.slice(0, n), clipped: true };
}

function asObject(v: unknown): Record<string, unknown> | null {
  if (v == null || typeof v !== "object" || Array.isArray(v)) return null;
  return v as Record<string, unknown>;
}

function unwrap(value: unknown): unknown {
  const o = asObject(value);
  if (!o) return value;
  if ("result" in o && o.result != null && typeof o.result === "object") return unwrap(o.result);
  if ("data" in o && o.data != null && typeof o.data === "object" && !("findings" in o) && !("lane" in o)) {
    return unwrap(o.data);
  }
  return o;
}

function extractBody(text: string): unknown | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  const direct = tryParseJson(trimmed);
  if (direct !== undefined) return unwrap(direct);
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1] != null) {
    const fromFence = tryParseJson(fence[1].trim());
    if (fromFence !== undefined) return unwrap(fromFence);
  }
  const sliced = sliceJsonValue(trimmed);
  if (sliced !== undefined) return unwrap(sliced);
  return undefined;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

function lineOf(v: unknown): number | null {
  if (v == null) return null;
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 1) return null;
  return n;
}

function normalizeFinding(row: unknown, lane: string): { finding: LaneFinding; clipped: boolean } | null {
  const o = asObject(row);
  if (!o) return null;
  const file = str(o.file).trim();
  if (file.length === 0) return null;
  const sev = SEVERITY[str(o.severity).toUpperCase()];
  if (!sev) return null;
  const cat = CATEGORY[str(o.category)] ?? LANE_CATEGORY[lane] ?? "correctness";
  const conf = CONFIDENCE[str(o.confidence).toLowerCase()] ?? "medium";
  let clipped = false;
  const title = clip(str(o.title).trim() || sev, LIMITS.title);
  const problem = clip(str(o.problem), LIMITS.problem);
  const evidence = clip(str(o.evidence), LIMITS.evidence);
  const fix = clip(str(o.fix), LIMITS.fix);
  const agent = clip(str(o.agent_prompt), LIMITS.agent_prompt);
  clipped = title.clipped || problem.clipped || evidence.clipped || fix.clipped || agent.clipped;
  return {
    finding: {
      severity: sev,
      category: cat,
      confidence: conf,
      file,
      line: lineOf(o.line),
      title: title.text,
      problem: problem.text,
      evidence: evidence.text,
      fix: fix.text,
      agent_prompt: agent.text,
    },
    clipped,
  };
}

function findingsFrom(body: unknown): unknown[] | null {
  if (Array.isArray(body)) return body;
  const o = asObject(body);
  if (!o) return null;
  if (Array.isArray(o.findings)) return o.findings;
  return null;
}

/** Pull a LaneResult out of model text. Unparseable input returns `{ error }`. */
export function parseFinderText(text: string, lane: string, model: string): ParsedFinder | { error: string } {
  const body = extractBody(text);
  if (body === undefined) return { error: "finder error: unparseable output" };
  const rows = findingsFrom(body);
  if (rows == null) return { error: "finder error: missing findings" };

  const findings: LaneFinding[] = [];
  let clipped = 0;
  let dropped = 0;
  for (const row of rows) {
    const n = normalizeFinding(row, lane);
    if (!n) {
      dropped++;
      continue;
    }
    if (n.clipped) clipped++;
    findings.push(n.finding);
  }
  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  if (findings.length > MAX_FINDINGS_PER_PASS) {
    dropped += findings.length - MAX_FINDINGS_PER_PASS;
    findings.length = MAX_FINDINGS_PER_PASS;
  }
  return {
    result: {
      lane,
      model,
      approve: findings.length === 0,
      findings,
    },
    clipped,
    dropped,
  };
}
