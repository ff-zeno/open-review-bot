import type { ChangedRanges, RelatedMap, RelatedSymbol } from "../context/types.ts";
import { goPack } from "../packs/go.ts";
import type { StackPack } from "../packs/types.ts";
import { JUDGE_FIELDS, type PrepareResult, type VerifierBatch, type VerifierFindingInput } from "./types.ts";
import { candidateRels, loadCodeWindow } from "./window.ts";

const JUDGE_SET: Record<string, true> = Object.fromEntries(JUDGE_FIELDS.map(k => [k, true]));

/** Labelled-finding fields the verifier is allowed to read. */
type LabelledRow = {
  finding_id?: unknown;
  title?: unknown;
  problem?: unknown;
  evidence?: unknown;
  file?: unknown;
  line?: unknown;
  severity?: unknown;
  category?: unknown;
};

function fieldString(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

export function repoRel(file: string): string {
  const rels = candidateRels(file);
  return rels[rels.length - 1] ?? file;
}

export function formatRelated(symbols: RelatedSymbol[], limit = 3): string | undefined {
  const parts: string[] = [];
  for (const s of symbols) {
    for (const sn of s.snippets) {
      if (parts.length >= limit) break;
      const name = sn.loc.symbol ?? s.symbol;
      parts.push(`# related ${sn.loc.file}:${sn.loc.line} ${name}\n${sn.text}`);
    }
    if (parts.length >= limit) break;
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

export async function toFindingInput(
  row: unknown,
  headDir: string,
): Promise<{ item: VerifierFindingInput } | { error: string }> {
  if (row == null || typeof row !== "object" || Array.isArray(row)) return { error: "missing finding_id" };
  const rec = row as LabelledRow;
  const id = rec.finding_id;
  if (typeof id !== "string" || id.length === 0) return { error: "missing finding_id" };
  const file = fieldString(rec.file);
  const line = typeof rec.line === "number" && Number.isInteger(rec.line) && rec.line > 0 ? rec.line : null;
  const evidence = fieldString(rec.evidence);
  const win = await loadCodeWindow(headDir, file, line, evidence);
  const item: VerifierFindingInput = {
    finding_id: id,
    title: fieldString(rec.title),
    problem: fieldString(rec.problem),
    evidence,
    file,
    line,
    severity: fieldString(rec.severity),
    category: fieldString(rec.category),
    code_window: win.window,
  };
  if (win.error) item.code_error = win.error;
  return { item };
}

export function splitBatches(items: VerifierFindingInput[], batchSize: number): VerifierBatch[] {
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("batch-size must be an integer >= 1");
  const batches: VerifierBatch[] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    batches.push({ index: batches.length, items: items.slice(i, i + batchSize) });
  }
  return batches;
}

function changedFromItems(items: VerifierFindingInput[], pack: StackPack): ChangedRanges[] {
  const byFile = new Map<string, [number, number][]>();
  for (const it of items) {
    if (it.line == null) continue;
    const path = repoRel(it.file);
    if (!pack.verifyFilter(path)) continue;
    const ranges = byFile.get(path) ?? [];
    ranges.push([it.line, it.line]);
    byFile.set(path, ranges);
  }
  return [...byFile].map(([path, lines]) => ({ path, lines }));
}

async function loadRelated(headDir: string, items: VerifierFindingInput[], pack: StackPack): Promise<RelatedMap> {
  const changed = changedFromItems(items, pack);
  if (changed.length === 0) return {};
  try {
    return await pack.relatedContext(headDir, changed, { maxBytesPerFile: 4000 });
  } catch {
    return {};
  }
}

export async function prepareBatches(
  labelled: unknown,
  headDir: string,
  batchSize: number,
  pack: StackPack = goPack,
): Promise<PrepareResult> {
  if (!Array.isArray(labelled)) throw new Error("labelled findings must be a JSON array");
  const items: VerifierFindingInput[] = [];
  for (const row of labelled) {
    const got = await toFindingInput(row, headDir);
    if ("error" in got) throw new Error(got.error);
    items.push(got.item);
  }
  const related = await loadRelated(headDir, items, pack);
  for (const item of items) {
    const snip = formatRelated(related[repoRel(item.file)] ?? []);
    if (snip) item.related = snip;
  }
  return { batches: splitBatches(items, batchSize), finding_ids: items.map(x => x.finding_id) };
}

export function leaksJudgeFields(value: unknown): boolean {
  if (value == null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(leaksJudgeFields);
  for (const k of Object.keys(value)) {
    if (JUDGE_SET[k]) return true;
  }
  for (const v of Object.values(value)) {
    if (v != null && typeof v === "object" && leaksJudgeFields(v)) return true;
  }
  return false;
}
