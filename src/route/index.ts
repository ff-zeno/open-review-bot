import { join } from "node:path";
import { ROOT } from "../lib/config.ts";
import { getPack } from "../packs/index.ts";
import { goPack } from "../packs/go.ts";
import { clusterFiles } from "./cluster.ts";
import { laneEligibility } from "./eligibility.ts";
import { costUsd, createJevClient, createMercuryClient, createOpenAIClient } from "./clients.ts";
import { lanesFor, loadRouteRules, loadRouteRulesFile, skipReason, tagCluster } from "./rules.ts";
import {
  type ClusterDraft,
  type Criticality,
  type DecideOutput,
  type DecideMode,
  type DecisionClient,
  type RouteCluster,
  type RouteInput,
  type RouteOpts,
  type RoutePlan,
  type RouteRules,
  type RouteStats,
} from "./types.ts";

const DEFAULT_PATCH_BUDGET = 6_000;
const DEFAULT_CONCURRENCY = 4;

export { clusterFiles, clusterId, filesFromDiff } from "./cluster.ts";
export { laneEligibility, eligibilitySignature } from "./eligibility.ts";
export { createJevClient, createMercuryClient, createOpenAIClient } from "./clients.ts";
export { loadRouteRules, loadRouteRulesFile, parseRouteRules, tagCluster } from "./rules.ts";
export type { RouteCluster, RouteInput, RouteOpts, RoutePlan } from "./types.ts";

function truncatePatch(draft: ClusterDraft, budget: number): string {
  let out = "";
  for (const f of draft.files) {
    if (!f.patch) continue;
    const next = out.length === 0 ? f.patch : `${out}\n${f.patch}`;
    if (next.length > budget) {
      return next.slice(0, budget);
    }
    out = next;
  }
  return out;
}

function keepLanes(selected: string[], eligible: string[] | undefined): string[] {
  if (!eligible) return selected;
  const allow = new Set(eligible);
  return selected.filter(l => allow.has(l));
}

function finish(
  draft: ClusterDraft,
  allLanes: string[],
  decided_by: RouteCluster["decided_by"],
  tags: string[],
  selected: string[],
  frontier: boolean,
  extra: { generated?: boolean; tiny?: boolean; confidence?: number; surface?: boolean },
): RouteCluster {
  const kept = keepLanes(selected, draft.eligible);
  const laneSet = new Set(kept);
  const eligible = draft.eligible ? new Set(draft.eligible) : undefined;
  const skipped = allLanes
    .filter(lane => !laneSet.has(lane))
    .map(lane => ({
      lane,
      reason: extra.generated
        ? skipReason({ lane, decided_by, tags, generated: true, tiny: extra.tiny, surface: extra.surface })
        : eligible && !eligible.has(lane)
          ? "no eligible files"
          : skipReason({ lane, decided_by, tags, generated: extra.generated, tiny: extra.tiny, surface: extra.surface }),
    }));
  const cluster: RouteCluster = {
    id: draft.id,
    files: draft.files.map(f => f.path),
    tags,
    lanes: allLanes.filter(l => laneSet.has(l)),
    frontier,
    decided_by,
    skipped,
  };
  if (draft.eligible) cluster.eligible = draft.eligible;
  if (extra.confidence != null) cluster.confidence = extra.confidence;
  return cluster;
}

function fallbackAll(draft: ClusterDraft, allLanes: string[], confidence?: number): RouteCluster {
  const kept = keepLanes(allLanes, draft.eligible);
  const laneSet = new Set(kept);
  const eligible = draft.eligible ? new Set(draft.eligible) : undefined;
  const cluster: RouteCluster = {
    id: draft.id,
    files: draft.files.map(f => f.path),
    tags: [],
    lanes: allLanes.filter(l => laneSet.has(l)),
    frontier: false,
    decided_by: "fallback-all",
    skipped: allLanes
      .filter(lane => !laneSet.has(lane))
      .map(lane => ({
        lane,
        reason: eligible && !eligible.has(lane) ? "no eligible files" : `fallback-all: tags [none] do not select ${lane}`,
      })),
  };
  if (draft.eligible) cluster.eligible = draft.eligible;
  if (confidence != null) cluster.confidence = confidence;
  return cluster;
}

function clientFor(mode: DecideMode, opts: RouteOpts): DecisionClient {
  if (mode === "jev") return createJevClient(opts);
  if (mode === "openai") return createOpenAIClient(opts);
  if (mode === "mercury") return createMercuryClient(opts);
  throw new Error(`no decision client for ${mode}`);
}

async function mapPool<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Math.min(n, items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < items.length) {
        const i = next;
        next += 1;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

function recordUsage(stats: RouteStats | undefined, client: DecisionClient, usage: { input_tokens: number; output_tokens: number }): void {
  if (!stats) return;
  stats.calls += 1;
  stats.input_tokens += usage.input_tokens;
  stats.output_tokens += usage.output_tokens;
  stats.cost_usd += costUsd(client.id, usage);
}

async function ask(
  client: DecisionClient,
  draft: ClusterDraft,
  opts: RouteOpts,
  tags: readonly string[],
  criticality: boolean,
): Promise<DecideOutput> {
  const decided = await client.decide({
    id: draft.id,
    files: draft.files.map(f => ({ path: f.path, added: f.added, removed: f.removed })),
    patch: truncatePatch(draft, opts.patchBudget ?? DEFAULT_PATCH_BUDGET),
    tags,
    criticality,
  });
  recordUsage(opts.stats, client, decided.usage);
  return decided;
}

function withCriticality(cluster: RouteCluster, client: DecisionClient, c: Criticality | undefined): RouteCluster {
  if (!c) return cluster;
  cluster.criticality = c.level;
  cluster.criticality_p = c.p;
  cluster.criticality_by = client.id;
  return cluster;
}

async function decideOne(
  client: DecisionClient,
  draft: ClusterDraft,
  rules: RouteRules,
  allLanes: string[],
  minConfidence: number,
  opts: RouteOpts,
): Promise<RouteCluster> {
  try {
    const decided = await ask(client, draft, opts, rules.tags.map(t => t.name), opts.criticality === true);
    if (decided.confidence < minConfidence) {
      return withCriticality(fallbackAll(draft, allLanes, decided.confidence), client, decided.criticality);
    }
    const planned = lanesFor(decided.tags, draft, rules, allLanes);
    const cluster = finish(draft, allLanes, client.id, decided.tags, planned.lanes, decided.frontier || planned.frontier, {
      confidence: decided.confidence,
      surface: planned.surface,
    });
    return withCriticality(cluster, client, decided.criticality);
  } catch {
    if (opts.stats) opts.stats.errors += 1;
    return fallbackAll(draft, allLanes);
  }
}

/** Rules already chose the lanes; ask the client for criticality alone. A failure leaves the cluster unscored. */
async function scoreOne(client: DecisionClient, draft: ClusterDraft, cluster: RouteCluster, opts: RouteOpts): Promise<RouteCluster> {
  try {
    const decided = await ask(client, draft, opts, [], true);
    return withCriticality(cluster, client, decided.criticality);
  } catch {
    if (opts.stats) opts.stats.errors += 1;
    return cluster;
  }
}

export async function route(input: RouteInput, opts: RouteOpts = {}): Promise<RoutePlan> {
  const rules = opts.rules ?? (opts.rulesPath
    ? await loadRouteRulesFile(opts.rulesPath)
    : opts.repo
      ? await loadRouteRules(opts.repo, opts.root ?? ROOT)
      : await loadRouteRulesFile(join(ROOT, "packs/go/route-rules.yml")));
  const minConfidence = opts.minConfidence ?? rules.min_confidence;
  const allLanes = input.lanes;
  const pack = opts.repo ? getPack(opts.repo.pack) : goPack;
  const drafts = clusterFiles(input.files, opts.clusterKey ?? pack.clusterKey, path =>
    laneEligibility(path, {
      repo: opts.repo,
      // Without repo lane config nothing restricts files, so requested lanes stay eligible too.
      packLanes: opts.repo ? pack.defaultLanes : [...new Set([...pack.defaultLanes, ...allLanes])],
      generatedGlobs: pack.generatedGlobs,
      skipGlobs: rules.skip_globs,
    }),
  );
  const ruled: { draft: ClusterDraft; cluster: RouteCluster }[] = [];
  const pending: ClusterDraft[] = [];
  for (const draft of drafts) {
    const hit = tagCluster(draft, rules);
    if (!hit.decided) {
      pending.push(draft);
      continue;
    }
    const planned = lanesFor(hit.tags, draft, rules, allLanes, { tiny: hit.tiny, generated: hit.generated });
    ruled.push({
      draft,
      cluster: finish(draft, allLanes, "rules", hit.tags, planned.lanes, planned.frontier, {
        generated: hit.generated,
        tiny: hit.tiny,
        surface: planned.surface,
      }),
    });
  }
  const mode: DecideMode = opts.decide ?? "none";
  const client = opts.client ?? (mode !== "none" ? clientFor(mode, opts) : null);
  const decided: RouteCluster[] = [];
  if (client) {
    type Job = { draft: ClusterDraft; cluster?: RouteCluster };
    const jobs: Job[] = pending.map(draft => ({ draft }));
    if (opts.criticality) jobs.push(...ruled);
    else decided.push(...ruled.map(r => r.cluster));
    const done = await mapPool(jobs, opts.concurrency ?? DEFAULT_CONCURRENCY, job =>
      job.cluster
        ? scoreOne(client, job.draft, job.cluster, opts)
        : decideOne(client, job.draft, rules, allLanes, minConfidence, opts),
    );
    decided.push(...done);
  } else {
    decided.push(...ruled.map(r => r.cluster));
    for (const draft of pending) decided.push(fallbackAll(draft, allLanes));
  }
  decided.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (opts.criticality) {
    const gate = client ? rules.criticality_gate[client.id] : undefined;
    for (const c of decided) c.critical_finder = c.criticality_p == null || gate == null || c.criticality_p >= gate;
  }
  return { clusters: decided };
}
