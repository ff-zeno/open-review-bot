import { join, resolve } from "node:path";
import type { AgentRunnerKind, ConsolidatedReport } from "../lib/types.ts";
import { invocationTag } from "../metrics/run-cost.ts";
import { assembleReview, parseDecision, type AssembleResult } from "./assemble.ts";
import { loadMemorySkips, type MemorySkip } from "../memory/index.ts";
import { buildOrchestratorInput, estimateTokens } from "./input.ts";
import { buildMergeInput, chunkReport, combineMerges, identityMerge, parseMergeOutput } from "./merge.ts";
import { extractJsonObject, runOmp, type OmpRun } from "./omp.ts";
import type { MergeResult, OrchestratorDecision, OrchestratorInput, VerdictMap } from "./types.ts";
import { pool } from "../finders/run.ts";
import { mapVerdicts } from "./verdicts.ts";

const ROOT = join(import.meta.dir, "../..");
const USAGE = `usage: orchestrate --consolidated <file> --tree <dir> --out <dir>
  [--verdicts <file> [--verdict-prefix <run>]]
  [--merged <file> | --skip-merge | --merge-model <provider/model> --merge-thinking <level>]
  [--model <provider/model>] [--thinking <level>]
Writes <out>/merged.json, orchestrator-input.json, decision.json, review.json, metrics.json.`;

export type Metrics = Pick<OmpRun, "ok" | "error" | "turns" | "usage" | "ms" | "provider_model"> & {
  model: string;
  thinking: string | null;
  /** Worker calls made (chunks or batches plus retries). */
  calls?: number;
  /** Per-chunk or per-batch problems that were retried or fell back. */
  notes?: string[];
};

/** Sum usage over calls; `ms` is wall time of the whole stage, not summed. */
function sumMetrics(runs: OmpRun[], model: string, thinking: string | null, ms: number, notes: string[]): Metrics {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  for (const r of runs) for (const k of Object.keys(usage) as (keyof typeof usage)[]) usage[k] += r.usage[k];
  const failed = runs.find(r => !r.ok);
  return {
    ok: runs.length > 0 && !failed, error: failed?.error, turns: runs.reduce((s, r) => s + r.turns, 0), usage, ms,
    provider_model: runs.find(r => r.provider_model)?.provider_model, model, thinking, calls: runs.length,
    ...(notes.length ? { notes } : {}),
  };
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const MERGE_CHUNK = 120;
const MERGE_ATTEMPTS = 2;
const MERGE_CONCURRENCY = 4;
/** Tool calls the final-review agent may make per call. */
export const FINAL_TOOL_CALLS = 10;

export interface AgentStageOpts {
  /** The review's head tree: the agent's cwd, read with read-only tools. */
  treeDir: string;
  signal?: AbortSignal;
  /** Names this invocation (job attempt and fallback pick) so no later call overwrites its usage log. */
  logTag?: string;
  /** Harness override for this stage call (`claude-code`, `omp`, `codex`, `antigravity`, `direct-api`). */
  runner?: AgentRunnerKind;
  /** Test seam: the omp executable. */
  ompBin?: string;
}

/**
 * Stage 4b: the consolidate agent session (Sonnet on the subscription in production). Reviews up to MERGE_CHUNK
 * candidates fit one session; larger reports split into chunks. Each chunk's output must partition exactly that
 * chunk's ids; a chunk that fails MERGE_ATTEMPTS times keeps its script groups (identity) while the other chunks
 * keep their regrouping. Throws only when every chunk failed.
 */
export async function runMerge(report: ConsolidatedReport, outDir: string, model: string, thinking: string | null, opts: AgentStageOpts): Promise<{ merged: MergeResult; metrics: Metrics }> {
  const logTag = opts.logTag ?? invocationTag(1);
  const chunks = chunkReport(report, MERGE_CHUNK);
  const runs: OmpRun[] = [];
  const notes: string[] = [];
  const t0 = performance.now();
  let okChunks = 0;
  const parts = await pool(chunks, MERGE_CONCURRENCY, async (chunk, i) => {
    const inPath = join(outDir, `merge-input.${i + 1}.json`);
    await Bun.write(inPath, `${JSON.stringify(buildMergeInput(chunk), null, 1)}\n`);
    for (let attempt = 1; attempt <= MERGE_ATTEMPTS; attempt++) {
      const run = await runOmp({
        model,
        thinking,
        runner: opts.runner,
        files: [join(ROOT, "prompts/consolidate-worker.md"), inPath],
        instruction: "Your cwd is the head tree of the change under review; read code only if a grouping is unclear from the candidates. Regroup the candidates by root cause, listing only the groups you merge or split. Return only the JSON object.",
        cwd: opts.treeDir,
        signal: opts.signal,
        bin: opts.ompBin,
      });
      runs.push(run);
      await Bun.write(join(outDir, `merge.${i + 1}.${logTag}.a${attempt}.jsonl`), run.stdout);
      try {
        if (!run.ok) throw new Error(`consolidate worker failed: ${run.error}`);
        const part = parseMergeOutput(chunk, extractJsonObject(run.text), model);
        okChunks++;
        return part;
      } catch (e) {
        notes.push(`chunk ${i + 1}/${chunks.length} attempt ${attempt}: ${errText(e).slice(0, 300)}`);
      }
    }
    notes.push(`chunk ${i + 1}/${chunks.length}: identity merge (${chunk.candidates.length} candidates)`);
    return identityMerge(chunk);
  });
  const metrics = sumMetrics(runs, model, thinking, Math.round(performance.now() - t0), notes);
  if (okChunks === 0) throw new Error(`consolidate worker failed on all ${chunks.length} chunks: ${notes.at(-2) ?? ""}`);
  return { merged: combineMerges(report, parts, model), metrics };
}

const ORCH_BATCH = 150;
const ORCH_ATTEMPTS = 3;
const ORCH_CONCURRENCY = 3;

/** Split items into batches of at most `max`, in input order; each refuted item rides with a batch citing its file. */
export function batchOrchestratorInput(input: OrchestratorInput, max = ORCH_BATCH): OrchestratorInput[] {
  const n = Math.max(1, Math.ceil(input.items.length / max));
  const size = Math.ceil(input.items.length / n);
  const batches: OrchestratorInput[] = Array.from({ length: n }, (_, b) => ({ ...input, items: input.items.slice(b * size, (b + 1) * size), refuted: [] }));
  for (const r of input.refuted) {
    const b = batches.find(x => x.items.some(i => i.file === r.file)) ?? batches[batches.length - 1]!;
    b.refuted.push(r);
  }
  return batches;
}

/** Merge batch decisions; walkthrough bullets are interleaved so every batch is represented in the first five. */
export function combineDecisions(parts: OrchestratorDecision[]): OrchestratorDecision {
  const walkthrough: string[] = [];
  for (let i = 0; parts.some(p => i < p.walkthrough.length); i++) for (const p of parts) if (i < p.walkthrough.length) walkthrough.push(p.walkthrough[i]!);
  return { walkthrough, keep: parts.flatMap(p => p.keep), reject: parts.flatMap(p => p.reject) };
}

/**
 * Stage 6: final-review agent calls plus assembly. Items go out in batches of at most ORCH_BATCH; after each call
 * the batch's undecided item ids are re-sent alone, up to ORCH_ATTEMPTS calls per batch. The agent runs in the head
 * tree and may make at most FINAL_TOOL_CALLS read-only tool calls, on files named in the findings only.
 * Writes decision.json, review.json and the raw jsonl into outDir.
 */
export async function runOrchestrator(
  report: ConsolidatedReport,
  merged: MergeResult,
  input: OrchestratorInput,
  outDir: string,
  model: string,
  thinking: string | null,
  opts: AgentStageOpts & { memorySkips?: MemorySkip[] },
): Promise<{ metrics: Metrics; assembled?: AssembleResult; error?: string }> {
  const logTag = opts.logTag ?? invocationTag(1);
  const treeDir = opts.treeDir;
  await Bun.write(join(outDir, "orchestrator-input.json"), `${JSON.stringify(input)}\n`);
  const batches = batchOrchestratorInput(input);
  const runs: OmpRun[] = [];
  const notes: string[] = [];
  const t0 = performance.now();
  const parts = await pool(batches, ORCH_CONCURRENCY, async (batch, b) => {
    const got: OrchestratorDecision[] = [];
    const decided = new Set<string>();
    let todo = batch;
    for (let attempt = 1; attempt <= ORCH_ATTEMPTS && todo.items.length + todo.refuted.length > 0; attempt++) {
      const tag = `b${b + 1}.a${attempt}`;
      const inPath = join(outDir, `orchestrator-input.${tag}.json`);
      await Bun.write(inPath, `${JSON.stringify(todo)}\n`);
      const scope = batches.length > 1 || attempt > 1 ? ` This document is one part of a larger review (${todo.items.length} of ${input.items.length} items); decide every item in it.` : "";
      const run = await runOmp({
        model,
        thinking,
        runner: opts.runner,
        files: [join(ROOT, "prompts/orchestrator.md"), inPath],
        instruction: `Your cwd is the head tree of the change under review. You may confirm a finding with read-only code tools: at most ${FINAL_TOOL_CALLS} tool calls in total, and read only files named in the findings. Decide every item.${scope} Return only the JSON object.`,
        cwd: treeDir,
        signal: opts.signal,
        bin: opts.ompBin,
      });
      runs.push(run);
      await Bun.write(join(outDir, `orchestrator.${logTag}.${tag}.jsonl`), run.stdout);
      try {
        if (!run.ok) throw new Error(`orchestrator failed: ${run.error}`);
        const d = parseDecision(extractJsonObject(run.text));
        const wanted = new Set(todo.items.map(i => i.id).concat(todo.refuted.map(r => r.id)));
        // Keep only first decisions for ids this call was asked about; stray or repeated ids are ignored.
        const fresh = <T extends { item: string }>(xs: T[]) => {
          const out = xs.filter(x => wanted.has(x.item) && !decided.has(x.item));
          for (const x of out) decided.add(x.item);
          return out;
        };
        got.push({ walkthrough: d.walkthrough, keep: fresh(d.keep), reject: fresh(d.reject) });
      } catch (e) {
        await Bun.write(join(outDir, `orchestrator.${tag}.txt`), run.text);
        notes.push(`batch ${b + 1}/${batches.length} attempt ${attempt}: ${errText(e).slice(0, 300)}`);
      }
      const missing = todo.items.filter(i => !decided.has(i.id));
      if (missing.length && attempt < ORCH_ATTEMPTS) notes.push(`batch ${b + 1}/${batches.length} attempt ${attempt}: ${missing.length} undecided, re-sent`);
      // Refuted ids are optional to decide; only re-send them alongside undecided items when the call itself failed.
      todo = { ...todo, items: missing, refuted: got.length ? [] : todo.refuted.filter(r => !decided.has(r.id)) };
    }
    return combineDecisions(got);
  });
  const metrics = sumMetrics(runs, model, thinking, Math.round(performance.now() - t0), notes);
  try {
    const decision = combineDecisions(parts);
    const assembled = await assembleReview(report, merged, input, decision, treeDir, {
      memorySkips: opts.memorySkips ?? await loadMemorySkips(outDir),
    });
    if (assembled.notes.length > 0) decision.notes = assembled.notes;
    await Bun.write(join(outDir, "decision.json"), `${JSON.stringify(decision, null, 2)}\n`);
    await Bun.write(join(outDir, "review.json"), `${JSON.stringify(assembled.review, null, 2)}\n`);
    return { metrics, assembled, error: assembled.errors.length ? assembled.errors.join("; ") : undefined };
  } catch (e) {
    return { metrics, error: errText(e) };
  }
}

export async function orchestrateCommand(args: string[]): Promise<number> {
  const a = args[0] === "orchestrate" ? args.slice(1) : args;
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < a.length; i++) {
    const k = a[i] ?? "";
    if (!k.startsWith("--")) {
      console.error(`unexpected argument: ${k}\n${USAGE}`);
      return 2;
    }
    const name = k.slice(2);
    if (name === "help" || name === "skip-merge") flags[name] = true;
    else if (i + 1 < a.length) flags[name] = a[++i] ?? "";
    else {
      console.error(`--${name} needs a value\n${USAGE}`);
      return 2;
    }
  }
  if (flags.help) {
    console.log(USAGE);
    return 0;
  }
  const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);
  const consolidated = str("consolidated");
  const tree = str("tree");
  const out = str("out");
  if (!consolidated || !tree || !out) {
    console.error(USAGE);
    return 2;
  }
  const outDir = resolve(out);
  const report: ConsolidatedReport = await Bun.file(resolve(consolidated)).json();
  const treeDir = resolve(tree);

  let verdicts: VerdictMap = new Map();
  const vPath = str("verdicts");
  if (vPath) verdicts = mapVerdicts(report, await Bun.file(resolve(vPath)).json(), str("verdict-prefix"));

  let merged: MergeResult;
  const metrics: Record<string, unknown> = {};
  const mergedPath = str("merged");
  if (mergedPath) merged = parseMergeOutput(report, await Bun.file(resolve(mergedPath)).json(), null);
  else if (flags["skip-merge"]) merged = identityMerge(report);
  else {
    const r = await runMerge(report, outDir, str("merge-model") ?? "anthropic/claude-sonnet-5-5", str("merge-thinking") ?? "medium", { treeDir });
    merged = r.merged;
    metrics.merge = r.metrics;
  }
  await Bun.write(join(outDir, "merged.json"), `${JSON.stringify(merged, null, 2)}\n`);

  const input = buildOrchestratorInput(report, merged, verdicts);
  metrics.input_tokens_est = estimateTokens(input);
  const r = await runOrchestrator(report, merged, input, outDir, str("model") ?? "anthropic/claude-opus-5-5", str("thinking") ?? "medium", { treeDir });
  metrics.orchestrate = r.metrics;
  metrics.demoted = r.assembled?.demoted ?? [];
  await Bun.write(join(outDir, "metrics.json"), `${JSON.stringify(metrics, null, 2)}\n`);
  if (r.error) {
    console.error(`orchestrate: ${r.error}`);
    return 1;
  }
  console.log(join(outDir, "review.json"));
  return 0;
}
