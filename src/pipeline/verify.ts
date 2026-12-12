import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ROOT } from "../lib/config.ts";
import { runOmp } from "../orchestrate/omp.ts";
import { terminalProviderError } from "../lib/anthropic-billing.ts";
import type { Candidate, CandidateGroup, StageModelPick } from "../lib/types.ts";
import { goPack } from "../packs/go.ts";
import type { StackPack } from "../packs/types.ts";
import { invocationTag } from "../metrics/run-cost.ts";
import { dropReasonForSkip, writeMemorySkips, type MemorySkip, type PriorFinding, type VerifyMemoryConfig } from "../memory/index.ts";
import { applySupplyGate, completeVerdicts, parseVerifierText } from "../verify/parse.ts";
import { pool } from "../finders/run.ts";
import { prepareBatches } from "../verify/prepare.ts";
import { copyVerdicts, selectVerifyTargets } from "../verify/select.ts";
import type { ParsedVerdict } from "../verify/types.ts";

/** Findings per verify agent session (about 15; the operator's batch size). */
export const VERIFY_BATCH = 15;
/** Tool calls one verify session may make for its whole batch. */
const VERIFY_TOOL_CALLS = 10;

export async function runPipelineVerify(opts: {
  candidates: Candidate[];
  headDir: string;
  outDir: string;
  primary: StageModelPick;
  fallbacks: StageModelPick[];
  concurrency: number;
  /** Hard wall clock per attempt; the whole process group is killed past it. */
  timeoutSec: number;
  /** Extra attempts on the primary model before moving to fallbacks. */
  retries: number;
  /** Optional second-look model for verifier-refuted HIGH/CRITICAL findings. Defaults to the first fallback different from primary. */
  secondLook?: StageModelPick;
  /** Test seam: the omp executable; defaults to `omp.binary`. */
  ompBin?: string;
  signal?: AbortSignal;
  pack?: StackPack;
  /** Job attempt that makes these calls; stamped into batch and log names. */
  jobAttempt?: number;
  /** Duplicate groups from consolidation; when set, one representative is verified and the verdict is copied. */
  groups?: CandidateGroup[];
  /** Earlier reviews of the same repo/PRs. */
  prior?: PriorFinding[];
  verifyMemory?: VerifyMemoryConfig;
}): Promise<ParsedVerdict[]> {
  if (opts.candidates.length === 0) {
    await mkdir(opts.outDir, { recursive: true });
    await writeMemorySkips(opts.outDir, []);
    return [];
  }
  const dest = join(opts.outDir, "verify");
  await mkdir(dest, { recursive: true });
  const selected = opts.groups != null || (opts.prior != null && opts.prior.length > 0)
    ? selectVerifyTargets(opts.candidates, { groups: opts.groups, prior: opts.prior, config: opts.verifyMemory })
    : { toVerify: opts.candidates, copies: new Map<string, string>(), skips: [] as MemorySkip[] };
  await writeMemorySkips(opts.outDir, selected.skips);
  const verifiedIds = new Set(selected.toVerify.map(c => c.id));
  const skipVerdicts: ParsedVerdict[] = selected.skips.map(s => ({
    finding_id: s.candidate_id,
    verdict: "refuted",
    reason: dropReasonForSkip(s),
  }));
  const summary = {
    verified: selected.toVerify.length,
    copied: selected.copies.size,
    skipped_single_model_low: selected.skips.filter(s => s.reason === "single_model_low").length,
    skipped_refuted_before: selected.skips.filter(s => s.reason === "refuted_before").length,
    still_open: selected.skips.filter(s => s.reason === "still_open").length,
    skipped_wontfix: selected.skips.filter(s => s.reason === "wontfix").length,
  };
  if (selected.toVerify.length === 0) {
    await Bun.write(join(dest, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
    await Bun.write(join(dest, "verdicts.json"), `${JSON.stringify(skipVerdicts, null, 2)}\n`);
    return skipVerdicts;
  }
  const labelled = selected.toVerify.map(c => ({
    finding_id: c.id,
    title: c.title,
    problem: c.problem,
    evidence: c.evidence,
    file: c.file,
    line: c.line,
    severity: c.severity,
    category: c.category,
  }));
  const prepared = await prepareBatches(labelled, opts.headDir, VERIFY_BATCH, opts.pack ?? goPack);
  // Primary gets 1 + retries attempts; each fallback gets one.
  const attempts = [...Array.from({ length: 1 + opts.retries }, () => opts.primary), ...opts.fallbacks];
  const walls: { batch: number; attempt: number; model: string; ms: number; ok: boolean; failure?: string }[] = [];
  const results: ParsedVerdict[][] = new Array(prepared.batches.length);
  await pool(prepared.batches.map((batch, i) => ({ batch, i })), opts.concurrency, async ({ batch, i }) => {
    const batchPath = join(dest, `batch-${String(batch.index).padStart(2, "0")}.${invocationTag(opts.jobAttempt ?? 1)}.json`);
    await Bun.write(batchPath, `${JSON.stringify(batch, null, 2)}\n`);
    const expected = batch.items.map(it => it.finding_id);
    const supply = Object.fromEntries(
      batch.items.map(it => [it.finding_id, { code_window: it.code_window, related: it.related }]),
    );
    const resolved = new Map<string, ParsedVerdict>();
    let last: ParsedVerdict[] = [];
    for (let a = 0; a < attempts.length; a++) {
      opts.signal?.throwIfAborted();
      const unresolved = expected.filter(id => !resolved.has(id));
      if (unresolved.length === 0) break;
      const attemptPath = batchPath.replace(/\.json$/, `.a${a + 1}.input.json`);
      await Bun.write(attemptPath, JSON.stringify({ ...batch, items: batch.items.filter(it => unresolved.includes(it.finding_id)) }));
      const pick = attempts[a]!;
      const t0 = performance.now();
      let got: { ok: boolean; verdicts: ParsedVerdict[]; failure?: string };
      try {
        got = await runBatch({
          pick,
          attempt: a + 1,
          batchPath: attemptPath,
          headDir: opts.headDir,
          expected: unresolved,
          supply,
          timeoutSec: opts.timeoutSec,
          ompBin: opts.ompBin,
          signal: opts.signal,
        });
      } catch (err) {
        if (opts.signal?.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
        const failure = err instanceof Error ? err.message : String(err);
        const verdicts = completeVerdicts([], unresolved, `verification error: ${failure}`);
        for (const row of verdicts) row.model = pick.model;
        got = { ok: false, verdicts, failure };
      }
      const ms = Math.round(performance.now() - t0);
      walls.push({ batch: batch.index, attempt: a + 1, model: pick.model, ms, ok: got.ok, ...(got.failure ? { failure: got.failure } : {}) });
      last = got.verdicts;
      for (const row of got.verdicts) {
        if (!row.reason?.startsWith("verification error:") && !resolved.has(row.finding_id)) resolved.set(row.finding_id, row);
      }
      if (expected.every(id => resolved.has(id))) break;
    }
    results[i] = completeVerdicts([...resolved.values(), ...last], expected);
  });
  let all = results.flat();
  const look = opts.secondLook ?? opts.fallbacks.find(p => p.model !== opts.primary.model);
  if (look) {
    const byCand = new Map(opts.candidates.map(c => [c.id, c]));
    const redoIds = all
      .filter(v => v.verdict === "refuted" && v.model !== look.model)
      .map(v => v.finding_id)
      .filter(id => {
        if (!verifiedIds.has(id)) return false;
        const s = byCand.get(id)?.severity;
        return s === "HIGH" || s === "CRITICAL";
      });
    if (redoIds.length > 0) {
      const want = new Set(redoIds);
      const items = prepared.batches.flatMap(b => b.items).filter(it => want.has(it.finding_id));
      const supply = Object.fromEntries(items.map(it => [it.finding_id, { code_window: it.code_window, related: it.related }]));
      const batchPath = join(dest, `second-look.${invocationTag(opts.jobAttempt ?? 1)}.json`);
      await Bun.write(batchPath, `${JSON.stringify({ index: 0, items }, null, 2)}\n`);
      const t0 = performance.now();
      let got: { ok: boolean; verdicts: ParsedVerdict[]; failure?: string };
      try {
        got = await runBatch({
          pick: look,
          attempt: 1,
          batchPath,
          headDir: opts.headDir,
          expected: redoIds,
          supply,
          timeoutSec: opts.timeoutSec,
          ompBin: opts.ompBin,
          signal: opts.signal,
        });
      } catch (err) {
        if (opts.signal?.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
        const failure = err instanceof Error ? err.message : String(err);
        const verdicts = completeVerdicts([], redoIds, `verification error: ${failure}`);
        for (const row of verdicts) row.model = look.model;
        got = { ok: false, verdicts, failure };
      }
      walls.push({
        batch: -1,
        attempt: 1,
        model: look.model,
        ms: Math.round(performance.now() - t0),
        ok: got.ok,
        ...(got.failure ? { failure: got.failure } : {}),
      });
      const standing = new Map(all.map(v => [v.finding_id, v]));
      for (const row of got.verdicts) {
        if (row.verdict === "upheld") standing.set(row.finding_id, row);
      }
      all = [...standing.values()];
    }
  }
  all = copyVerdicts(all, selected.copies);
  if (skipVerdicts.length) all = [...all, ...skipVerdicts];
  await Bun.write(join(dest, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  await Bun.write(
    join(dest, "timings.json"),
    `${JSON.stringify({ concurrency: opts.concurrency, timeout_s: opts.timeoutSec, retries: opts.retries, batches: walls }, null, 2)}\n`,
  );
  await Bun.write(join(dest, "verdicts.json"), `${JSON.stringify(all, null, 2)}\n`);
  return all;
}


/** One verify agent session: Sonnet (or a fallback) in the head tree with read-only tools; same verdict JSON as before. */
async function runBatch(o: {
  pick: StageModelPick;
  attempt: number;
  batchPath: string;
  headDir: string;
  expected: string[];
  supply: Record<string, { code_window: string; related?: string }>;
  timeoutSec: number;
  ompBin?: string;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; verdicts: ParsedVerdict[]; failure?: string }> {
  const stem = `${o.batchPath.replace(/\.json$/, "")}.${slug(o.pick.model)}${o.attempt > 1 ? `.a${o.attempt}` : ""}`;
  const run = await runOmp({
    model: o.pick.model,
    thinking: o.pick.thinking,
    runner: o.pick.runner,
    files: [join(ROOT, "prompts/verify.md"), o.batchPath],
    instruction: `Your cwd is the head tree of the change under review. Finding paths are relative to it; strip a leading tree/. You may use read-only code tools (at most ${VERIFY_TOOL_CALLS} tool calls for the whole batch), and only where the supplied code windows are not enough. Do not read outside this tree. Judge every items[] finding. Return only the JSON array of verdicts.`,
    cwd: o.headDir,
    maxTimeSec: o.timeoutSec,
    signal: o.signal,
    bin: o.ompBin,
  });
  await Bun.write(`${stem}.jsonl`, run.stdout);
  if (run.stderr.length > 0) await Bun.write(`${stem}.stderr`, run.stderr);
  const providerError = terminalProviderError(run.stdout);
  const parsed = providerError ? { error: `verification error: ${providerError}` } : run.text.length > 0 ? parseVerifierText(run.text) : { error: "verification error: empty model text" };
  const rows = "error" in parsed ? [] : parsed;
  const failure = run.timedOut ? `timeout after ${o.timeoutSec}s on ${o.pick.model} (attempt ${o.attempt})` : "error" in parsed ? parsed.error : run.code !== 0 ? `omp exit ${run.code}` : undefined;
  const selected = new Map<string, ParsedVerdict>();
  for (const row of applySupplyGate(rows, o.supply)) {
    const prior = selected.get(row.finding_id);
    if (!prior || (prior.reason?.startsWith("verification error:") && !row.reason?.startsWith("verification error:"))) {
      selected.set(row.finding_id, row);
    }
  }
  const verdicts = completeVerdicts([...selected.values()], o.expected, failure ? `verification error: ${failure}` : undefined);
  for (const row of verdicts) row.model = o.pick.model;
  return { ok: verdicts.every(row => !row.reason?.startsWith("verification error:")), verdicts, ...(failure ? { failure } : {}) };
}

function slug(model: string): string {
  return model.replaceAll("/", "--");
}
