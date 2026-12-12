import { candidateId } from "../consolidate/candidates.ts";
import type { Candidate, Category } from "../lib/types.ts";
import { clip, firstLines, normalizeRepoPath } from "./candidate.ts";

const SEVERITY: Record<string, true> = { CRITICAL: true, HIGH: true, MEDIUM: true, LOW: true, NIT: true };
const CATEGORY: Record<Category, true> = {
  security: true,
  correctness: true,
  runtime: true,
  contracts: true,
  tests: true,
  hygiene: true,
  docs: true,
  data: true,
  deploy: true,
  performance: true,
  a11y: true,
  ux: true,
};

type MappedHit = {
  check_id: string;
  path: string;
  line: number | null;
  endLine: number | null;
  message: string;
  lines: string;
  engineSeverity: string | undefined;
  metadata: Record<string, unknown>;
};

export function firstAddedLine(
  added: Record<string, Set<number>>,
  file: string,
  start: number | null,
  end: number | null,
): number | null {
  if (start == null || start < 1) return null;
  const set = added[file];
  if (!set) return null;
  const last = end != null && end >= start ? end : start;
  for (let n = start; n <= last; n++) {
    if (set.has(n)) return n;
  }
  return null;
}

export function ruleIdFromCheckId(checkId: string): string {
  const last = checkId.split(".").pop();
  return last && last.length > 0 ? last : checkId;
}

function strField(obj: object, key: string): string | undefined {
  if (!(key in obj)) return undefined;
  const v: unknown = Reflect.get(obj, key);
  return typeof v === "string" ? v : undefined;
}

function metaString(meta: Record<string, unknown>, key: string): string | undefined {
  const v = meta[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function parseOpenGrepJson(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw != null && typeof raw === "object" && "results" in raw && Array.isArray(raw.results)) {
    return raw.results;
  }
  return [];
}

function posLine(obj: object, key: string): number | null {
  if (!(key in obj)) return null;
  const pos = Reflect.get(obj, key);
  if (pos == null || typeof pos !== "object" || !("line" in pos)) return null;
  const n = Reflect.get(pos, "line");
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function readHit(raw: unknown): MappedHit | null {
  if (raw == null || typeof raw !== "object") return null;
  const path = strField(raw, "path") ?? "";
  const check_id = strField(raw, "check_id") ?? "unknown";
  const line = posLine(raw, "start");
  const endLine = posLine(raw, "end");
  let message = "";
  let lines = "";
  let engineSeverity: string | undefined;
  let metadata: Record<string, unknown> = {};
  if ("extra" in raw && raw.extra != null && typeof raw.extra === "object") {
    message = strField(raw.extra, "message") ?? "";
    lines = strField(raw.extra, "lines") ?? "";
    engineSeverity = strField(raw.extra, "severity");
    if ("metadata" in raw.extra && raw.extra.metadata != null && typeof raw.extra.metadata === "object" && !Array.isArray(raw.extra.metadata)) {
      for (const [k, v] of Object.entries(raw.extra.metadata)) metadata[k] = v;
    }
  }
  return { check_id, path, line, endLine, message, lines, engineSeverity, metadata };
}

function fallbackSeverity(raw: string | undefined): Candidate["severity"] {
  switch ((raw ?? "").toUpperCase()) {
    case "ERROR":
    case "CRITICAL":
      return "HIGH";
    case "WARNING":
      return "MEDIUM";
    default:
      return "LOW";
  }
}

export function candidatesFromOpenGrep(
  raw: unknown,
  added: Record<string, Set<number>>,
  opts: { root?: string } = {},
): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const item of parseOpenGrepJson(raw)) {
    const hit = readHit(item);
    if (!hit) continue;
    const file = normalizeRepoPath(hit.path, opts.root);
    const line = firstAddedLine(added, file, hit.line, hit.endLine);
    if (line == null) continue;
    const meta = hit.metadata;
    const ruleId = ruleIdFromCheckId(hit.check_id);
    const title = clip(metaString(meta, "title") ?? (hit.message || ruleId), 120);
    const sevRaw = (metaString(meta, "severity") ?? "").toUpperCase();
    const severity: Candidate["severity"] = SEVERITY[sevRaw] ? (sevRaw as Candidate["severity"]) : fallbackSeverity(hit.engineSeverity);
    const catRaw = metaString(meta, "category") ?? "";
    const category: Category = CATEGORY[catRaw as Category] ? (catRaw as Category) : "hygiene";
    const precise = meta.precise === true || meta.precise === "true";
    const problem = clip(hit.message || title, 800);
    const evidence = clip(firstLines(hit.lines, 3), 400);
    const fix = clip(metaString(meta, "fix") ?? "", 600);
    const agent_prompt = clip(metaString(meta, "agent_prompt") ?? fix, 800);
    const origin = `opengrep:${ruleId}`;
    const id = candidateId("static", origin, file, line, title);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      severity,
      category,
      confidence: precise ? "high" : "medium",
      file,
      line,
      title,
      problem,
      evidence,
      fix,
      agent_prompt,
      source: "static",
      lane: "static",
      origin,
    });
  }
  return out;
}
