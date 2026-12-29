import { mkdir } from "node:fs/promises";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { compressDiff } from "../compress/compress.ts";
import { consolidate, type LaneOutcome } from "../consolidate/index.ts";
import type { RelatedMap } from "../context/types.ts";
import { changedRanges } from "../context/relmap.ts";
import { planFinderJobs, planFrontierPasses } from "../finders/egress.ts";
import { applyPartialBanner, estimateFinderWork, formatEstimateLine } from "../finders/estimate.ts";
import { buildPackets } from "../finders/packets.ts";
import { runPass, type FinderModel } from "../finders/run.ts";
import { renderPacket } from "../finders/render.ts";
import { modelProvider, runScheduledPasses, timeoutForModel } from "../finders/schedule.ts";
import type { LlmCall } from "../llm/client.ts";
import { cacheGroupKey } from "../llm/request.ts";
import { callClaudeFinder } from "../runners/claude-code.ts";
import { invocationTag } from "../metrics/run-cost.ts";
import {
  DEFAULT_DEEPSEEK_TOKEN_BUDGET,
  DEFAULT_LARGE_PACKET_THRESHOLD,
  DEFAULT_LARGE_RELMAP_FRACTION,
  DEFAULT_PROVIDER_CONCURRENCY,
  DEFAULT_TIMEOUT_OVERRIDES,
  type BuildPacketsResult,
  type EnsembleKind,
} from "../finders/types.ts";
import { applyChecklistLanes, compactNeedsOrchestrator, identityDecision, materializeChecklistPrompt } from "../finders/shape.ts";
import { assignLaneIds, writeRunDir, type PassRecord, type RunDirMeta } from "../finders/write-run.ts";
import { validateManifest } from "../lib/schema.ts";
import type { GlobalConfig, Manifest, RepoConfig, Review, StageModelPick, StageRouting } from "../lib/types.ts";
import { collectPriorFindings, loadMemorySkips, type PriorFinding } from "../memory/index.ts";
import type { StackPack } from "../packs/types.ts";
import { getPack, goPack, materializeFinderPrompts } from "../packs/index.ts";
import { assembleReview } from "../orchestrate/assemble.ts";
import { runMerge, runOrchestrator } from "../orchestrate/command.ts";
import { buildOrchestratorInput } from "../orchestrate/input.ts";
import { identityMerge } from "../orchestrate/merge.ts";
import { mapVerdicts } from "../orchestrate/verdicts.ts";
import { parseDiffHunks, filterPatchByPaths } from "../prepare/diff.ts";
import { ensureStaticLane } from "../prepare/manifest.ts";
import { matchesAny, normalizeRepoPath } from "../prepare/match.ts";
import { computeReleaseCoverage, loadReviewedHeads, type CoverageResult } from "../release/coverage.ts";
import { filesFromDiff } from "../route/cluster.ts";
import { route } from "../route/index.ts";
import { type DecideMode, type RouteStats } from "../route/types.ts";
import { isReleasePr, runTriage, triageSummary } from "../triage/index.ts";
import { loadFinderRun } from "./replay.ts";
import { runPipelineVerify } from "./verify.ts";

export type PipelineResult = {
  timings: Record<string, number>;
  reviewPath: string;
  partial?: boolean;
};

export type RunV2Opts = {
  cfg: GlobalConfig;
  repo?: RepoConfig;
  runDir: string;
  headDir: string;
  baseDir?: string | null;
  diffPath: string;
  findersFrom?: string;
  /** Bypass triage shaping: always run the full all-triggered pipeline. */
  forceFull?: boolean;
  /** PR base branch and title, forwarded to triage. */
  baseBranch?: string;
  headBranch?: string;
  title?: string;
  alreadyReviewedCommits?: string;
  log?: (msg: string) => void;
  /** Called as each timed stage starts (triage, route, …, orchestrate). */
  onStage?: (stage: string, detail?: string) => void;
  signal?: AbortSignal;
  ompBin?: string;
  /** Job attempt making these calls (worker: the claimed attempt; CLI: 1). Stamped into every billed artifact. */
  attempt?: number;
  /** Phase 4 coverage hook: local lanes use this diff when present. */
  localLaneDiff?: string;
  /** Bare mirror used for release coverage blame. */
  gitDir?: string;
  finderBudget?: { deadlineMs?: number; costCeilingUsd?: number };
  /** Test seam: the finder model call (default: the direct API client). */
  finderCall?: LlmCall;
};

type Clock = { timings: Record<string, number>; onStage?: (stage: string, detail?: string) => void };

async function timed<T>(name: string, clock: Clock, fn: () => Promise<T>): Promise<T> {
  clock.onStage?.(name);
  const t0 = performance.now();
  try {
    return await fn();
  } finally {
    clock.timings[name] = Math.round(performance.now() - t0);
  }
}

async function tryReleaseCoverage(opts: {
  log: (msg: string) => void;
  stateDb: string;
  repo: string;
  gitDir?: string;
  headSha?: string | null;
  baseSha?: string | null;
  diff: string;
  runDir: string;
}): Promise<CoverageResult | undefined> {
  if (!opts.gitDir || !opts.headSha || !opts.baseSha || /^0+$/.test(opts.baseSha)) {
    opts.log("coverage skipped: missing gitDir or SHAs; local lanes use the whole diff");
    return undefined;
  }
  try {
    const reviewed = await loadReviewedHeads(opts.stateDb, opts.repo);
    const coverage = await computeReleaseCoverage({
      gitDir: opts.gitDir,
      headSha: opts.headSha,
      baseSha: opts.baseSha,
      diff: opts.diff,
      reviewed,
    });
    await Bun.write(join(opts.runDir, "coverage.json"), `${JSON.stringify({
      uncoveredHunks: coverage.uncoveredHunks,
      coveredHunks: coverage.coveredHunks,
      coveredBy: coverage.coveredBy,
      summary: coverage.summary,
    }, null, 2)}\n`);
    opts.log(`coverage: ${coverage.summary}`);
    return coverage;
  } catch (e) {
    opts.log(`coverage failed (${e instanceof Error ? e.message : String(e)}); local lanes use the whole diff`);
    return undefined;
  }
}

async function annotateReviewArtifacts(reviewPath: string, runDir: string, coverage?: CoverageResult): Promise<void> {
  if (!existsSync(reviewPath)) return;
  const review = JSON.parse(await Bun.file(reviewPath).text()) as Review;
  let changed = false;
  if (coverage?.summary) {
    const line = `Coverage: ${coverage.summary}`;
    if (!review.walkthrough.includes(line)) {
      review.walkthrough = [line, ...review.walkthrough];
      changed = true;
    }
  }
  const summaryPath = join(runDir, "verify", "summary.json");
  if (existsSync(summaryPath) && existsSync(join(runDir, "memory.json"))) {
    try {
      const summary = JSON.parse(await Bun.file(summaryPath).text()) as Record<string, unknown>;
      const memory = JSON.parse(await Bun.file(join(runDir, "memory.json")).text()) as Record<string, unknown>;
      await Bun.write(join(runDir, "memory.json"), `${JSON.stringify({ ...memory, verify: summary }, null, 2)}\n`);
    } catch {
      /* summary is observational */
    }
  }
  if (changed) await Bun.write(reviewPath, `${JSON.stringify(review, null, 2)}\n`);
}


/**
 * Related-code context is best-effort: the Go pack needs `go` on PATH to build its helper.
 * Failures (other than aborts) log one line and yield an empty map.
 */
export async function relatedContextOrEmpty(
  pack: Pick<StackPack, "relatedContext">,
  headDir: string,
  diff: string,
  log: (msg: string) => void,
  signal?: AbortSignal,
): Promise<RelatedMap> {
  try {
    return await pack.relatedContext(headDir, changedRanges(diff), { maxBytesPerFile: 16_000 });
  } catch (e) {
    signal?.throwIfAborted();
    if (e instanceof Error && e.name === "AbortError") throw e;
    log(`relmap skipped: ${e instanceof Error ? e.message : String(e)}`);
    return {};
  }
}

function routeDecideMode(model: string): DecideMode {
  if (model === "rules") return "none";
  if (model === "openai") return model;
  if (model === "jev" || model === "rules+jev") return "jev";
  return "none";
}

function finderSpec(pick: StageModelPick, slug: string): FinderModel {
  return {
    slug,
    label: pick.model,
    model: pick.model,
    thinking: pick.thinking,
    shuffle: false,
    price: { input: 0, output: 0, cacheRead: 0 },
  };
}

async function readHeadFile(treeDir: string, rel: string): Promise<string | null> {
  if (rel.length === 0 || rel.includes("\0")) return null;
  const candidate = join(treeDir, rel);
  const relTo = relative(treeDir, candidate);
  if (relTo === ".." || relTo.startsWith(`..${sep}`) || isAbsolute(relTo)) return null;
  const f = Bun.file(candidate);
  if (!(await f.exists())) return null;
  return f.text();
}

async function loadManifest(path: string): Promise<Manifest | null> {
  const f = Bun.file(path);
  if (!(await f.exists())) return null;
  const checked = await validateManifest(await f.json());
  return checked.ok ? checked.value : null;
}

async function withFallback<T>(picks: StageModelPick[], fn: (pick: StageModelPick, index: number) => Promise<T>): Promise<T> {
  let last: unknown;
  for (const [index, pick] of picks.entries()) {
    try {
      return await fn(pick, index);
    } catch (e) {
      last = e;
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

/** Stable model-major ordering keeps lane ids independent of process completion order. */
export async function runFinderEnsemble(opts: {
  built: BuildPacketsResult;
  stages: StageRouting["finders"];
  runDir: string;
  promptDir: string;
  signal?: AbortSignal;
  /** Test seam: the model call (default: the direct API client). */
  call?: LlmCall;
  claudeBinary?: string;
  jobAttempt?: number;
  ensemble?: EnsembleKind;
  isRelease?: boolean;
  sensitivePaths?: readonly string[];
  deadlineMs?: number;
  costCeilingUsd?: number;
  log?: (msg: string) => void;
}): Promise<PassRecord[]> {
  const critical = new Set(opts.built.plan.clusters.filter(c => c.critical_finder).map(c => c.id));
  const jobs = planFinderJobs({
    packets: opts.built.packets,
    passes: opts.built.passes,
    stages: opts.stages,
    ensemble: opts.ensemble,
  });
  const overrides = opts.stages.timeout_overrides ?? DEFAULT_TIMEOUT_OVERRIDES;
  const providerConcurrency = { ...DEFAULT_PROVIDER_CONCURRENCY, ...opts.stages.provider_concurrency };
  const onCreditExhaustion: LlmCall | undefined = opts.stages.claude_code_on_credit_exhaustion
    ? req => callClaudeFinder(req, opts.claudeBinary ?? "claude")
    : undefined;
  type Row = PassRecord & { usage?: { cacheRead?: number; cacheWrite?: number; cost?: { total?: number } } | null };
  // Packet tokens per item, the prefix size a Refuseless sibling should read from cache.
  const prefixTokens: number[] = [];
  const items: { model: string; tokens: number; group: string; run: (ctx: { ready: () => void }) => Promise<Row> }[] = jobs.map(job => {
    const spec = finderSpec(job.pick, job.slug);
    prefixTokens.push(job.packet.tokens);
    return {
      model: job.pick.model,
      tokens: job.packet.tokens,
      group: cacheGroupKey(spec.model, spec.thinking, renderPacket(job.packet)),
      run: async ({ ready }) => {
        opts.signal?.throwIfAborted();
        const rec = await runPass({
          spec,
          packet: job.packet,
          pass: job.pass,
          promptDir: opts.promptDir,
          workDir: join(opts.runDir, "finder-work", encodeURIComponent(job.pick.model)),
          timeoutSec: timeoutForModel(job.pick.model, opts.stages.timeout_s, overrides),
          idleTimeoutSec: opts.stages.idle_timeout_s,
          signal: opts.signal,
          call: opts.call,
          onCreditExhaustion,
          onReady: ready,
          jobAttempt: opts.jobAttempt,
          deadlineMs: opts.deadlineMs,
        });
        return { ...rec, egress: { set: job.set, reason: job.reason } };
      },
    };
  });
  if (opts.stages.frontier) {
    const spec = finderSpec(opts.stages.frontier, "frontier");
    const modelWorkDir = join(opts.runDir, "finder-work", encodeURIComponent(spec.model), "frontier");
    const frontierPasses = planFrontierPasses({
      built: opts.built,
      ensemble: opts.ensemble,
      isRelease: opts.isRelease,
      cap: opts.stages.frontier_packet_cap,
      sensitivePaths: opts.sensitivePaths,
    });
    for (const pass of frontierPasses) {
      const source = opts.built.packets.find(p => p.id === pass.packet_id);
      if (!source) throw new Error(`missing packet ${pass.packet_id}`);
      const packet = { ...source, clusters: source.clusters.filter(c => critical.has(c.id)) };
      const selectedPass = { ...pass, cluster_ids: pass.cluster_ids.filter(id => critical.has(id)) };
      prefixTokens.push(source.tokens);
      items.push({
        model: spec.model,
        tokens: source.tokens,
        group: cacheGroupKey(spec.model, spec.thinking, renderPacket(packet)),
        run: async ({ ready }) => {
          opts.signal?.throwIfAborted();
          return runPass({
            spec, packet, pass: selectedPass, promptDir: opts.promptDir,
            workDir: modelWorkDir,
            timeoutSec: timeoutForModel(spec.model, opts.stages.timeout_s, overrides),
            idleTimeoutSec: opts.stages.idle_timeout_s,
            onCreditExhaustion,
            signal: opts.signal, call: opts.call, onReady: ready, jobAttempt: opts.jobAttempt, deadlineMs: opts.deadlineMs,
          });
        },
      });
    }
  }
  // Wait for every pass (started or queued) so billed logs land, then rethrow the first failure in record order.
  const scheduled = await runScheduledPasses({
    items,
    providerConcurrency,
    signal: opts.signal,
    deadlineMs: opts.deadlineMs,
    costCeilingUsd: opts.costCeilingUsd,
    costOf: rec => rec.usage?.cost?.total ?? 0,
  });
  warnColdSiblings(items, scheduled.results, scheduled.primers, prefixTokens, opts.log ?? (m => console.error(m)));
  if (scheduled.partial) {
    await Bun.write(join(opts.runDir, "partial.json"), `${JSON.stringify({
      reason: opts.deadlineMs != null && Date.now() >= opts.deadlineMs ? "prepare_timeout" : "cost_ceiling",
      finished_passes: scheduled.results.filter(r => r != null).length,
      skipped_passes: scheduled.skipped.filter(Boolean).length,
      cost_usd: scheduled.costUsd,
    }, null, 2)}\n`);
  }
  if (scheduled.firstError) throw scheduled.firstError;
  return scheduled.results.filter((r): r is Row => r != null);
}

/**
 * Warn when a cache group's sibling read less than half its prefix from cache (plan Phase 8 metric). The prefix is
 * the primer's cached plus written tokens for Anthropic, else the packet's estimated tokens. Replayed passes count:
 * their logs carry the original call's usage. A sibling that ended in an error (429, timeout) is not a cache miss.
 */
export function warnColdSiblings(
  items: { model: string; group: string }[],
  results: Array<{ usage?: { cacheRead?: number; cacheWrite?: number } | null; error?: string; subscriptionRetry?: boolean } | undefined>,
  primers: Set<number>,
  prefixTokens: number[],
  log: (msg: string) => void,
): void {
  const primerOf = new Map<string, number>();
  for (const idx of primers) primerOf.set(items[idx]!.group, idx);
  items.forEach((item, idx) => {
    const rec = results[idx];
    const primer = primerOf.get(item.group);
    if (primers.has(idx) || primer == null || !rec?.usage || rec.error || rec.subscriptionRetry || results[primer]?.subscriptionRetry) return;
    const primed = results[primer]?.usage;
    const prefix = modelProvider(item.model) === "anthropic"
      ? (primed?.cacheRead ?? 0) + (primed?.cacheWrite ?? 0)
      : prefixTokens[idx] ?? 0;
    const read = rec.usage.cacheRead ?? 0;
    if (prefix > 0 && read < prefix / 2) {
      log(`finders: cache warning: ${item.model} group ${item.group.slice(0, 12)} sibling read ${read} of ${prefix} prefix tokens from cache`);
    }
  });
}

/**
 * v2 cascade: triage -> route -> compress per cluster -> relmap -> static -> finders -> consolidate
 * -> verify -> merge -> orchestrate -> review.json. Shadow only; never posts.
 * Triage shapes the finder stage: skip (static, docs-kb checklist only when docs changed),
 * compact (one selected-lane checklist pass per `finders.models`; orchestrator only when a P0/P1
 * survives verification), focused (selected lanes on the normal ensemble), full (every lane).
 */
export async function runV2Pipeline(opts: RunV2Opts): Promise<PipelineResult> {
  const log = opts.log ?? ((msg: string) => console.error(msg));
  opts.signal?.throwIfAborted();
  const stages: StageRouting | undefined = opts.cfg.stages;
  if (!stages) throw new Error("pipeline v2 requires stages in config/open-review-bot.yml");
  const runDir = resolve(opts.runDir);
  const attempt = opts.attempt ?? 1;
  if (!Number.isInteger(attempt) || attempt < 1) throw new Error(`job attempt must be a positive integer, got ${attempt}`);
  const headDir = resolve(opts.headDir);
  const baseDir = opts.baseDir == null ? null : resolve(opts.baseDir);
  const diffPath = resolve(opts.diffPath);
  await mkdir(runDir, { recursive: true });
  const diff = await Bun.file(diffPath).text();
  await Bun.write(join(runDir, "diff.patch"), diff);
  await Bun.write(join(runDir, "diff-hunks.json"), `${JSON.stringify(parseDiffHunks(diff), null, 2)}\n`);

  const pack = opts.repo ? getPack(opts.repo.pack) : goPack;
  const clock: Clock = { timings: {}, onStage: opts.onStage };
  const timings = clock.timings;
  const files = filesFromDiff(diff);
  const triage = opts.findersFrom || stages.triage?.enabled === false
    ? null
    : await timed("triage", clock, async () =>
        runTriage({ diff, repo: opts.repo, cfg: opts.cfg, baseBranch: opts.baseBranch, headBranch: opts.headBranch, title: opts.title, forceFull: opts.forceFull, alreadyReviewedCommits: opts.alreadyReviewedCommits, runDir, jobAttempt: attempt }),
      );
  // runTriage writes runDir/triage.json; skip already selects docs-kb only when docs changed.
  const shape = triage?.shape ?? "full";
  if (triage) {
    const summary = triageSummary(triage);
    opts.onStage?.("triage", summary);
    log(`triage: ${summary}`);
  }
  const lanes = triage ? triage.selected.map(s => s.lane) : [...pack.defaultLanes];
  const light = shape === "skip" || shape === "compact";
  const stats: RouteStats = { calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, errors: 0 };
  const decide = routeDecideMode(stages.route.model);
  const routeOpts = { stats, clusterKey: pack.clusterKey, repo: opts.repo, root: opts.cfg.root };
  const plan = await timed("route", clock, async () => {
    try {
      return await route({ files, lanes }, { ...routeOpts, decide, criticality: decide !== "none" });
    } catch (e) {
      opts.signal?.throwIfAborted();
      log(`route ${decide} failed (${e instanceof Error ? e.message : String(e)}); rules only`);
      return await route({ files, lanes }, { ...routeOpts, decide: "none" });
    }
  });
  if (triage?.critical_behavior_p != null &&
      triage.critical_behavior_p >= (opts.cfg.stages?.triage?.critical_behavior_threshold ?? .9)) {
    const sensitive = new Set(triage.facts.sensitive_paths);
    const localized = plan.clusters.filter(cluster => cluster.critical_finder || cluster.files.some(path => sensitive.has(path)));
    const targets = localized.length > 0 ? localized : plan.clusters.filter(cluster => cluster.files.some(path => !matchesAny(path, pack.generatedGlobs)));
    for (const cluster of targets) cluster.critical_finder = true;
    triage.shape_reasons.push(localized.length > 0
      ? "critical behavior: frontier on route-critical or sensitive-path clusters"
      : "critical behavior without file localization: conservative frontier on non-generated clusters");
    await Bun.write(join(runDir, "triage.json"), `${JSON.stringify({ ...triage, job_attempt: attempt }, null, 2)}\n`);
  }
  opts.signal?.throwIfAborted();
  await Bun.write(join(runDir, "route.json"), `${JSON.stringify({ job_attempt: attempt, plan, stats }, null, 2)}\n`);

  const compressed = await timed("compress", clock, async () => {
    const out: { id: string; tokens: number; files: number; dropped: number }[] = [];
    for (const cluster of plan.clusters) {
      const want: Record<string, true> = {};
      for (const p of cluster.files) want[normalizeRepoPath(p)] = true;
      const clusterDiff = filterPatchByPaths(diff, p => want[normalizeRepoPath(p)] === true);
      const result = compressDiff(clusterDiff, {
        tokenBudget: 40_000,
        headTree: headDir,
        generatedGlobs: pack.generatedGlobs,
        expandPath: pack.expandPath,
      });
      out.push({ id: cluster.id, tokens: result.total_tokens, files: result.files.length, dropped: result.dropped.length });
    }
    return out;
  });
  opts.signal?.throwIfAborted();
  await Bun.write(join(runDir, "compress.json"), `${JSON.stringify(compressed, null, 2)}\n`);

  const relmap = await timed("relmap", clock, () =>
    relatedContextOrEmpty(pack, headDir, diff, log, opts.signal),
  );
  await Bun.write(join(runDir, "relmap.json"), `${JSON.stringify(relmap, null, 2)}\n`);

  const existing = (await loadManifest(join(runDir, "manifest.json"))) ?? undefined;
  const shaSource = existing ?? (opts.findersFrom ? await loadManifest(join(resolve(opts.findersFrom), "manifest.json")) : null);
  const baseSha = shaSource && !/^0+$/.test(shaSource.base_sha) ? shaSource.base_sha : null;
  const staticResult = await timed("static", clock, () =>
    pack.staticChecks({
      root: opts.cfg.root,
      repo: opts.repo,
      headDir,
      baseDir,
      diffPatch: diff,
      toolsBin: join(opts.cfg.root, "work/tools/bin"),
      signal: opts.signal,
      baseSha,
      log,
    }),
  );
  opts.signal?.throwIfAborted();
  await Bun.write(join(runDir, "static.json"), `${JSON.stringify(staticResult, null, 2)}\n`);
  if (staticResult.errors.length > 0) {
    for (const err of staticResult.errors) log(`static: ${err}`);
  }

  let manifest: Manifest;
  let laneResults: Map<string, LaneOutcome>;
  let coverage: CoverageResult | undefined;

  if (opts.findersFrom) {
    const replayed = await timed("finders", clock, () => loadFinderRun(resolve(opts.findersFrom!)));
    laneResults = replayed.laneResults;
    const meta = existing ?? replayed.manifest;
    manifest = {
      ...replayed.manifest,
      job_id: meta.job_id,
      repo: meta.repo,
      pr: meta.pr,
      head_sha: meta.head_sha,
      base_sha: meta.base_sha,
      base_ref: meta.base_ref,
      max_inline: meta.max_inline,
      created_at: new Date().toISOString(),
      lanes: ensureStaticLane(replayed.manifest.lanes, staticResult.errors),
    };
    await mkdir(join(runDir, "raw"), { recursive: true });
    for (const [id, res] of laneResults) {
      const stem = id.replace("#", "-");
      await Bun.write(join(runDir, "raw", `${stem}.json`), `${JSON.stringify(res, null, 2)}\n`);
    }
  } else {
    const threshold = stages.finders.large_packet_threshold ?? DEFAULT_LARGE_PACKET_THRESHOLD;
    const release = triage?.is_release === true || isReleasePr(opts.baseBranch, opts.headBranch, opts.repo);
    let ensemble: EnsembleKind = light ? "standard" : (triage?.ensemble ?? (release ? "large" : "standard"));
    const largeBudget = stages.finders.deepseek_token_budget ?? DEFAULT_DEEPSEEK_TOKEN_BUDGET;
    let localLaneDiff = opts.localLaneDiff;
    if (release && !light) {
      coverage = await tryReleaseCoverage({
        log,
        stateDb: opts.cfg.state_db,
        repo: opts.repo?.name ?? existing?.repo ?? "",
        gitDir: opts.gitDir,
        headSha: existing?.head_sha,
        baseSha: existing?.base_sha,
        diff,
        runDir,
      });
      if (coverage) localLaneDiff = coverage.uncoveredDiff;
    }
    const packetArgs = (kind: EnsembleKind) => ({
      diff,
      headTree: headDir,
      plan,
      relmap,
      staticCandidates: staticResult.candidates,
      staticErrors: staticResult.errors,
      pack,
      repo: opts.repo,
      root: opts.cfg.root,
      lanes,
      localLaneDiff,
      ...(light
        ? { packetBudget: Number.POSITIVE_INFINITY }
        : kind === "large"
          ? {
              ensemble: "large" as const,
              clusterBudget: largeBudget,
              packetBudget: largeBudget,
              relmapFraction: stages.finders.relmap_fraction ?? DEFAULT_LARGE_RELMAP_FRACTION,
              nonServiceDirs: stages.finders.non_service_dirs,
            }
          : {}),
    });
    let built = await timed("finders-packets", clock, () => buildPackets(packetArgs(ensemble)));
    if (!light && ensemble === "standard" && built.packets.length > threshold) {
      ensemble = "large";
      if (triage) {
        triage.ensemble = "large";
        triage.shape_reasons.push(`packet count ${built.packets.length} > ${threshold}: large ensemble`);
        await Bun.write(join(runDir, "triage.json"), `${JSON.stringify({ ...triage, job_attempt: attempt }, null, 2)}\n`);
      }
      built = await buildPackets(packetArgs("large"));
    }
    if (light) {
      applyChecklistLanes(built, lanes);
    }
    await Bun.write(join(runDir, "packets.json"), `${JSON.stringify({ packets: built.packets, passes: built.passes }, null, 2)}\n`);
    const promptDir = join(runDir, "finder-prompts");
    const finderRepo = opts.repo ?? { name: "unknown/unknown", pack: pack.name };
    if (light) await materializeChecklistPrompt(opts.cfg.root, promptDir, finderRepo, lanes, built.packets);
    else await materializeFinderPrompts(opts.cfg.root, promptDir, finderRepo, [...new Set(built.passes.map(p => p.lane))]);
    const finderStages = light ? { ...stages.finders, extra_models: [], frontier: null } : stages.finders;
    const estimateJobs: { model: string; tokens: number }[] = planFinderJobs({
      packets: built.packets, passes: built.passes, stages: finderStages, ensemble,
    }).map(j => ({ model: j.pick.model, tokens: j.packet.tokens }));
    if (finderStages.frontier) {
      for (const pass of planFrontierPasses({
        built, ensemble, isRelease: release, cap: finderStages.frontier_packet_cap, sensitivePaths: opts.repo?.sensitive_paths,
      })) {
        estimateJobs.push({ model: finderStages.frontier.model, tokens: built.packets.find(p => p.id === pass.packet_id)?.tokens ?? 0 });
      }
    }
    const estimate = estimateFinderWork({
      ensemble,
      packets: built.packets.length,
      jobs: estimateJobs,
      providerConcurrency: { ...DEFAULT_PROVIDER_CONCURRENCY, ...finderStages.provider_concurrency },
    });
    await Bun.write(join(runDir, "estimate.json"), `${JSON.stringify(estimate, null, 2)}\n`);
    const estimateLine = formatEstimateLine(estimate);
    opts.onStage?.("finders", estimateLine);
    log(estimateLine);
    const records = await timed("finders", clock, () => runFinderEnsemble({
      built, stages: finderStages, runDir, promptDir, signal: opts.signal, call: opts.finderCall, jobAttempt: attempt, log,
      claudeBinary: opts.cfg.runner?.claude_code?.binary,
      ensemble, isRelease: release, sensitivePaths: opts.repo?.sensitive_paths,
      deadlineMs: opts.finderBudget?.deadlineMs, costCeilingUsd: opts.finderBudget?.costCeilingUsd,
    }));
    const meta: RunDirMeta = existing
      ? {
          job_id: existing.job_id,
          repo: existing.repo,
          pr: existing.pr,
          head_sha: existing.head_sha,
          base_sha: existing.base_sha,
          base_ref: existing.base_ref,
          max_inline: existing.max_inline,
        }
      : {
          job_id: "pipeline",
          repo: opts.repo?.name ?? "unknown/unknown",
          pr: 1,
          head_sha: "0".repeat(40),
          base_sha: "0".repeat(40),
          base_ref: "master",
          max_inline: opts.repo?.max_inline ?? 15,
        };
    const written = await writeRunDir({ outDir: runDir, diff, meta, records, pack: pack.name });
    manifest = { ...written.manifest, lanes: ensureStaticLane(written.manifest.lanes, staticResult.errors) };
    laneResults = new Map();
    const ids = assignLaneIds(records.map(r => r.pass));
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]!;
      const id = ids[i]!;
      laneResults.set(id, rec.error ? { error: rec.error } : { ...rec.result, lane: id });
    }
  }

  const v = await validateManifest(manifest);
  if (!v.ok) throw new Error(`v2 manifest invalid: ${v.errors.join("; ")}`);
  await Bun.write(join(runDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  const hunks = parseDiffHunks(diff);
  const report = await timed("consolidate", clock, () =>
    consolidate({
      jobId: manifest.job_id,
      headSha: manifest.head_sha,
      manifest,
      laneResults,
      staticCandidates: staticResult.candidates,
      readHeadFile: rel => readHeadFile(headDir, rel),
      hunks,
    }),
  );
  await Bun.write(join(runDir, "consolidated.json"), `${JSON.stringify(report, null, 2)}\n`);

  let prior: PriorFinding[] = [];
  const memoryCfg = {
    low_nit_min_models: stages.verify.low_nit_min_models,
    memory_line_window: stages.verify.memory_line_window,
    memory_title_jaccard: stages.verify.memory_title_jaccard,
  };
  try {
    const db = new Database(opts.cfg.state_db, { readonly: true });
    try {
      const prs = new Set<number>();
      if (typeof manifest.pr === "number" && manifest.pr > 0) prs.add(manifest.pr);
      if (coverage) {
        for (const list of Object.values(coverage.coveredBy)) {
          for (const n of list) if (Number.isInteger(n) && n > 0) prs.add(n);
        }
      }
      prior = collectPriorFindings(db, {
        repo: manifest.repo,
        prs: [...prs],
        heads: manifest.head_sha ? [manifest.head_sha] : [],
      });
    } finally {
      db.close();
    }
  } catch (e) {
    log(`memory collect failed (${e instanceof Error ? e.message : String(e)}); verify continues without prior findings`);
  }
  await Bun.write(join(runDir, "memory.json"), `${JSON.stringify({
    prior_count: prior.length,
    prior,
  }, null, 2)}\n`);

  const verdictRows = await timed("verify", clock, () =>
    runPipelineVerify({
      candidates: report.candidates,
      headDir,
      outDir: runDir,
      primary: { model: stages.verify.model, thinking: stages.verify.thinking, runner: stages.verify.runner },
      fallbacks: stages.verify.fallbacks.map(f => ({ ...f, runner: f.runner ?? stages.verify.runner })),
      concurrency: stages.verify.concurrency,
      timeoutSec: stages.verify.timeout_s,
      retries: stages.verify.retries,
      signal: opts.signal,
      ompBin: opts.ompBin,
      pack,
      jobAttempt: attempt,
      groups: report.groups,
      prior,
      verifyMemory: memoryCfg,
    }),
  );
  const memorySkips = await loadMemorySkips(runDir);
  const verdicts = mapVerdicts(report, verdictRows);

  const mergePicks: StageModelPick[] = [
    { model: stages.merge.model, thinking: stages.merge.thinking, runner: stages.merge.runner },
    ...stages.merge.fallbacks.map(f => ({ ...f, runner: f.runner ?? stages.merge.runner })),
  ];
  const merged = await timed("merge", clock, () =>
    withFallback(mergePicks, async (pick, k) => {
      opts.signal?.throwIfAborted();
      const r = await runMerge(report, runDir, pick.model, pick.thinking, { treeDir: headDir, signal: opts.signal, logTag: `${invocationTag(attempt)}.p${k + 1}`, ompBin: opts.ompBin, runner: pick.runner });
      return r.merged;
    }).catch(e => {
      opts.signal?.throwIfAborted();
      log(`merge failed (${e instanceof Error ? e.message : String(e)}); identity merge`);
      return identityMerge(report);
    }),
  );
  await Bun.write(join(runDir, "merged.json"), `${JSON.stringify(merged, null, 2)}\n`);

  const input = buildOrchestratorInput(report, merged, verdicts);
  const orchPicks: StageModelPick[] = [
    { model: stages.orchestrate.model, thinking: stages.orchestrate.thinking, runner: stages.orchestrate.runner },
    ...stages.orchestrate.fallbacks.map(f => ({ ...f, runner: f.runner ?? stages.orchestrate.runner })),
  ];
  if (light && !compactNeedsOrchestrator(input)) {
    // No P0/P1 survived verification: keep every surviving merged item as-is, no orchestrator call.
    const decision = identityDecision(input, shape);
    await Bun.write(join(runDir, "decision.json"), `${JSON.stringify(decision, null, 2)}\n`);
    const assembled = await timed("assemble", clock, () => assembleReview(report, merged, input, decision, headDir, { memorySkips }));
    if (assembled.errors.length > 0) throw new Error(assembled.errors.join("; "));
    await Bun.write(join(runDir, "review.json"), `${JSON.stringify(assembled.review, null, 2)}\n`);
  } else {
    await timed("orchestrate", clock, () =>
      withFallback(orchPicks, async (pick, k) => {
        opts.signal?.throwIfAborted();
        const r = await runOrchestrator(report, merged, input, runDir, pick.model, pick.thinking, { treeDir: headDir, signal: opts.signal, logTag: `${invocationTag(attempt)}.p${k + 1}`, ompBin: opts.ompBin, runner: pick.runner, memorySkips });
        if (r.error || !r.assembled) throw new Error(r.error ?? "orchestrator produced no review");
        const errors = r.assembled.errors;
        if (errors.length > 0) throw new Error(errors.join("; "));
        return r.assembled;
      }),
    );

    // assembleReview writes via runOrchestrator into runDir/review.json. Evidence checks
    // look at runDir/tree, so the CLI/worker must point tree at headDir.
    if (!existsSync(join(runDir, "review.json"))) {
      const assembled = await assembleReview(report, merged, input, JSON.parse(await Bun.file(join(runDir, "decision.json")).text()), headDir, { memorySkips });
      await Bun.write(join(runDir, "review.json"), `${JSON.stringify(assembled.review, null, 2)}\n`);
    }
  }

  const reviewPath = join(runDir, "review.json");
  const partial = await applyPartialBanner(runDir);
  await annotateReviewArtifacts(reviewPath, runDir, coverage);
  await Bun.write(join(runDir, "pipeline-timings.json"), `${JSON.stringify(timings, null, 2)}\n`);
  log(`pipeline: ${Object.entries(timings).map(([k, ms]) => `${k}=${ms}ms`).join(" ")}`);
  return { timings, reviewPath, ...(partial ? { partial: true } : {}) };
}
