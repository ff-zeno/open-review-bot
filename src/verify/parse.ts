import type { ParsedVerdict, VerifierVerdict } from "./types.ts";

const VERDICTS: Record<string, VerifierVerdict> = {
  upheld: "upheld",
  refuted: "refuted",
  inconclusive: "inconclusive",
};

type Envelope = {
  verdicts?: unknown;
  data?: unknown;
};

type VerdictRow = {
  finding_id?: unknown;
  verdict?: unknown;
  reason?: unknown;
  counter_evidence?: unknown;
  p_real?: unknown;
  probability?: unknown;
};

function extractRows(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (value == null || typeof value !== "object") return null;
  const env = value as Envelope;
  if (Array.isArray(env.verdicts)) return env.verdicts;
  if (env.data != null && typeof env.data === "object" && !Array.isArray(env.data)) {
    const inner = env.data as Envelope;
    if (Array.isArray(inner.verdicts)) return inner.verdicts;
  }
  return null;
}

function tryParseJson(text: string): unknown | undefined {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function parseJsonl(text: string): unknown[] | null {
  const rows: unknown[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t.length === 0) continue;
    const v = tryParseJson(t);
    if (v === undefined) return null;
    rows.push(v);
  }
  return rows.length > 0 ? rows : null;
}

function sliceJsonValue(text: string): unknown | undefined {
  const startArr = text.indexOf("[");
  const startObj = text.indexOf("{");
  let start = -1;
  if (startArr >= 0 && (startObj < 0 || startArr < startObj)) start = startArr;
  else if (startObj >= 0) start = startObj;
  if (start < 0) return undefined;
  return tryParseJson(text.slice(start));
}

/** Pull a verdict list out of model text. Unparseable input returns null. */
export function extractVerdictRows(text: string): unknown[] | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;

  const fromDirect = extractRows(tryParseJson(trimmed));
  if (fromDirect != null) return fromDirect;

  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1] != null) {
    const fromFence = extractRows(tryParseJson(fence[1].trim()));
    if (fromFence != null) return fromFence;
  }

  const fromSlice = extractRows(sliceJsonValue(trimmed));
  if (fromSlice != null) return fromSlice;

  return parseJsonl(trimmed);
}

function parsePReal(rec: VerdictRow): number | undefined {
  const raw = rec.p_real ?? rec.probability;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return undefined;
  return Math.min(1, Math.max(0, n));
}

function normalizeOne(row: unknown): ParsedVerdict | null {
  if (row == null || typeof row !== "object" || Array.isArray(row)) return null;
  const rec = row as VerdictRow;
  const id = rec.finding_id;
  if (typeof id !== "string" || id.length === 0) return null;
  const mapped = typeof rec.verdict === "string" ? VERDICTS[rec.verdict] : undefined;
  const reason = typeof rec.reason === "string" ? rec.reason : "";
  const p_real = parsePReal(rec);
  if (mapped == null) {
    return {
      finding_id: id,
      verdict: "inconclusive",
      reason: `verification error: invalid verdict ${JSON.stringify(rec.verdict)}`,
      ...(p_real != null ? { p_real } : {}),
    };
  }
  if (mapped === "refuted" && (typeof rec.counter_evidence !== "string" || rec.counter_evidence.length === 0)) {
    return {
      finding_id: id,
      verdict: "inconclusive",
      reason: reason.length > 0 ? reason : "verification error: refuted without counter_evidence",
      ...(p_real != null ? { p_real } : {}),
    };
  }
  const out: ParsedVerdict = { finding_id: id, verdict: mapped, reason };
  if (typeof rec.counter_evidence === "string" && rec.counter_evidence.length > 0) {
    out.counter_evidence = rec.counter_evidence;
  }
  if (p_real != null) out.p_real = p_real;
  return out;
}

/** True when `file:line` appears as a numbered line in the supplied window/related text. */
export function counterEvidenceInSupply(ce: string, window: string, related?: string): boolean {
  const blob = related && related.length > 0 ? `${window}\n${related}` : window;
  const m = /:(\d+)\s*$/.exec(ce);
  if (m) {
    const line = m[1]!;
    if (new RegExp(`(^|\\n)\\s*${line}\\|`).test(blob)) return true;
  }
  return blob.includes(ce);
}

export function applySupplyGate(
  rows: ParsedVerdict[],
  supply: Record<string, { code_window: string; related?: string }>,
): ParsedVerdict[] {
  return rows.map(r => {
    if (r.verdict !== "refuted") return r;
    const s = supply[r.finding_id];
    const ce = r.counter_evidence;
    if (ce && s && counterEvidenceInSupply(ce, s.code_window, s.related)) return r;
    return {
      ...r,
      verdict: "inconclusive" as const,
      reason: (r.reason ?? "").length > 0 ? r.reason : "verification error: counter_evidence not in supplied code",
    };
  });
}

export function parseVerifierText(text: string): ParsedVerdict[] | { error: string } {
  const rows = extractVerdictRows(text);
  if (rows == null) return { error: "verification error: unparseable output" };
  const out: ParsedVerdict[] = [];
  for (const row of rows) {
    const n = normalizeOne(row);
    if (n != null) out.push(n);
  }
  return out;
}

/** First verdict per finding_id wins; expected ids with no row become inconclusive with `reason`. */
export function completeVerdicts(
  parsed: ParsedVerdict[],
  expectedIds: string[],
  reason = "verification error: missing output",
): ParsedVerdict[] {
  const byId = new Map<string, ParsedVerdict>();
  for (const v of parsed) {
    if (!byId.has(v.finding_id)) byId.set(v.finding_id, v);
  }
  const out: ParsedVerdict[] = [];
  for (const id of expectedIds) {
    const hit = byId.get(id);
    if (hit != null) {
      out.push(hit);
      continue;
    }
    out.push({
      finding_id: id,
      verdict: "inconclusive",
      reason,
    });
  }
  return out;
}

export function expectedIdsFromLabelled(labelled: unknown): string[] {
  if (!Array.isArray(labelled)) throw new Error("labelled findings must be a JSON array");
  const ids: string[] = [];
  for (const row of labelled) {
    if (row == null || typeof row !== "object" || Array.isArray(row)) continue;
    const id = (row as LabelledId).finding_id;
    if (typeof id === "string" && id.length > 0) ids.push(id);
  }
  return ids;
}

type LabelledId = { finding_id?: unknown };
