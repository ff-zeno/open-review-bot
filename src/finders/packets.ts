import { dirname } from "node:path";
import { compressDiff, estimateTokens } from "../compress/compress.ts";
import type { CompressedDiff } from "../compress/types.ts";
import type { RelatedMap, RelatedOptions, RelatedSymbol } from "../context/types.ts";
import { changedRanges } from "../context/relmap.ts";
import type { Candidate } from "../lib/types.ts";
import { goPack } from "../packs/go.ts";
import type { StackPack } from "../packs/types.ts";
import { isDenied, redactWithGitleaks } from "../prepare/egress.ts";
import { normalizeRepoPath } from "../prepare/match.ts";
import { filterPatchByPaths } from "../prepare/diff.ts";
import { filesFromDiff } from "../route/cluster.ts";
import { route } from "../route/index.ts";
import { type RouteCluster, type RoutePlan } from "../route/types.ts";
import { FINDER_LANES, LANE_CLASS } from "./lanes.ts";
import {
  DATA_FILE_KEEP_CHANGED_LINES,
  DATA_FILE_TRIM_THRESHOLD,
  DEFAULT_CLUSTER_BUDGET,
  DEFAULT_NON_SERVICE_DIRS,
  DEFAULT_PACKET_BUDGET,
  type BuildPacketsOpts,
  type BuildPacketsResult,
  type ClusterPayload,
  type FinderPass,
  type Packet,
  type StaticHint,
 } from "./types.ts";

const DEFAULT_MAX_BYTES_PER_FILE = 16_000;

export function hintsFor(files: string[], candidates: Candidate[]): StaticHint[] {
  const set = new Set(files);
  const out: StaticHint[] = [];
  for (const c of candidates) {
    if (!set.has(normalizeRepoPath(c.file))) continue;
    out.push({
      file: normalizeRepoPath(c.file),
      line: c.line,
      title: c.title,
      origin: c.origin,
      evidence: c.evidence,
    });
  }
  return out;
}

export function filterRelmap(map: RelatedMap, files: string[]): RelatedMap {
  const out: RelatedMap = {};
  for (const f of files) {
    const key = normalizeRepoPath(f);
    if (key in map) out[key] = map[key]!;
  }
  return out;
}

function payloadTokens(compressed: { total_tokens: number }, relmap: RelatedMap, hints: StaticHint[]): number {
  return compressed.total_tokens + estimateTokens(JSON.stringify(relmap)) + estimateTokens(JSON.stringify(hints));
}

/**
 * Trims a related-code map to at most `maxTokens` (same JSON estimate as the cluster payload).
 * Snippets drop first, lowest-ranked first: a symbol's later snippets before its earlier ones (relatedCode fills
 * them round-robin, called code and callers before referenced declarations), then farther code (other directory,
 * then same directory, then the changed file), then later in map order. If the bare symbols still do not fit,
 * symbols drop from the end, then whole files.
 */
export function trimRelmap(map: RelatedMap, maxTokens: number): RelatedMap {
  const limit = Math.max(0, Math.floor(maxTokens));
  if (estimateTokens(JSON.stringify(map)) <= limit) return map;
  const out: Record<string, RelatedSymbol[]> = {};
  const ranked: { snip: object; rank: number; dist: number; order: number; chars: number; left: { n: number } }[] = [];
  for (const [file, syms] of Object.entries(map)) {
    out[file] = syms.map(s => {
      const left = { n: s.snippets.length };
      s.snippets.forEach((snip, rank) => {
        const dist = snip.loc.file === file ? 0 : dirname(snip.loc.file) === dirname(file) ? 1 : 2;
        ranked.push({ snip, rank, dist, order: ranked.length, chars: JSON.stringify(snip).length, left });
      });
      return { ...s, snippets: [...s.snippets] };
    });
  }
  ranked.sort((a, b) => b.rank - a.rank || b.dist - a.dist || b.order - a.order);
  // Exact JSON length after drops: an element plus its separating comma when others remain in the array.
  // Math.ceil(chars / 4) is estimateTokens on that length; the loop below re-checks with estimateTokens itself.
  let chars = JSON.stringify(out).length;
  const dropped = new Set<object>();
  for (const r of ranked) {
    if (Math.ceil(chars / 4) <= limit) break;
    dropped.add(r.snip);
    chars -= r.chars + (r.left.n > 1 ? 1 : 0);
    r.left.n--;
  }
  for (const syms of Object.values(out)) for (const s of syms) s.snippets = s.snippets.filter(sn => !dropped.has(sn));
  const files = Object.keys(out);
  while (estimateTokens(JSON.stringify(out)) > limit) {
    const last = files.at(-1);
    if (last == null) break;
    if (out[last]!.length > 0) out[last]!.pop();
    else {
      delete out[last];
      files.pop();
    }
  }
  return out;
}

const DATA_FILE_RE = /\.(json|yaml|yml|toml|csv)$/i;
const DATA_TRIM_PROTECTED_LANES: Record<string, true> = { deploy: true, contracts: true, "sql-data": true };

function countChangedLines(patch: string): number {
  let n = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+") || line.startsWith("-")) n++;
  }
  return n;
}

function trimDataPatch(patch: string, keep: number): string {
  const total = countChangedLines(patch);
  if (total <= keep) return patch;
  const out: string[] = [];
  let kept = 0;
  for (const line of patch.split("\n")) {
    const isChanged = (line.startsWith("+") || line.startsWith("-")) && !line.startsWith("+++") && !line.startsWith("---");
    if (isChanged) {
      if (kept >= keep) continue;
      kept++;
    } else if (kept >= keep) {
      continue;
    }
    out.push(line);
  }
  out.push(`… trimmed ${total - keep} more changed lines (${total} total)`);
  return out.join("\n");
}

function trimClusterDataFiles(compressed: CompressedDiff, eligible: readonly string[]): CompressedDiff {
  if (eligible.some(l => DATA_TRIM_PROTECTED_LANES[l])) return compressed;
  let changed = false;
  const files = compressed.files.map(f => {
    if (!DATA_FILE_RE.test(f.path) || countChangedLines(f.patch) <= DATA_FILE_TRIM_THRESHOLD) return f;
    changed = true;
    const patch = trimDataPatch(f.patch, DATA_FILE_KEEP_CHANGED_LINES);
    return { ...f, patch, tokens: estimateTokens(patch) };
  });
  if (!changed) return compressed;
  return { ...compressed, files, total_tokens: files.reduce((s, f) => s + f.tokens, 0) };
}

export function clusterPayload(
  cluster: RouteCluster,
  diff: string,
  relmap: RelatedMap,
  candidates: Candidate[],
  opts: { tokenBudget: number; headTree?: string; pack?: StackPack; relmapFraction?: number },
): ClusterPayload | null {
  const files = cluster.files.map(normalizeRepoPath);
  const fileSet = new Set(files);
  const clusterDiff = filterPatchByPaths(diff, p => fileSet.has(normalizeRepoPath(p)));
  const pack = opts.pack ?? goPack;
  const eligible = cluster.eligible ?? cluster.lanes;
  let compressed = compressDiff(clusterDiff, {
    tokenBudget: opts.tokenBudget,
    ...(opts.headTree != null ? { headTree: opts.headTree } : {}),
    generatedGlobs: pack.generatedGlobs,
    expandPath: pack.expandPath,
  });
  compressed = trimClusterDataFiles(compressed, eligible);
  // The diff is never cut here; the related-code map gets whatever budget the diff and hints leave.
  const hints = hintsFor(files, candidates);
  const leftover = opts.tokenBudget - compressed.total_tokens - estimateTokens(JSON.stringify(hints));
  const relCap = opts.relmapFraction != null
    ? Math.min(leftover, Math.floor(opts.tokenBudget * opts.relmapFraction))
    : leftover;
  const cmap = trimRelmap(filterRelmap(relmap, files), relCap);
  const hasRel = Object.values(cmap).some(syms => syms.length > 0);
  if (compressed.files.length === 0 && hints.length === 0 && !hasRel) return null;
  return {
    id: cluster.id,
    files,
    lanes: [...cluster.lanes],
    eligible: [...eligible],
    tags: [...cluster.tags],
    tokens: payloadTokens(compressed, cmap, hints),
    compressed,
    relmap: cmap,
    hints,
  };
}

/** First-fit decreasing. A cluster larger than the bin gets its own packet. */
export function binPack(clusters: ClusterPayload[], packetBudget: number): Packet[] {
  const budget = Math.max(0, Math.floor(packetBudget));
  const ordered = [...clusters].sort((a, b) => b.tokens - a.tokens || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const packets: Packet[] = [];
  const remaining: number[] = [];
  for (const c of ordered) {
    let placed = -1;
    if (c.tokens <= budget) {
      for (let i = 0; i < packets.length; i++) {
        if (remaining[i]! >= c.tokens) {
          placed = i;
          break;
        }
      }
    }
    if (placed < 0) {
      placed = packets.length;
      packets.push({ id: `p${placed}`, clusters: [], tokens: 0, lanes: [] });
      remaining.push(Math.max(budget, c.tokens));
    }
    const p = packets[placed]!;
    p.clusters.push(c);
    p.tokens += c.tokens;
    remaining[placed]! -= c.tokens;
  }
  for (const p of packets) {
    p.clusters.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const lanes = new Set<string>();
    for (const c of p.clusters) for (const l of c.lanes) lanes.add(l);
    p.lanes = FINDER_LANES.filter(l => lanes.has(l));
  }
  return packets;
}

/** Top-level service folder, or `_other` for scripts/.github/root files. */
export function serviceFolder(files: string[], nonService: ReadonlySet<string>): string {
  const tops = new Set<string>();
  for (const f of files) {
    const slash = f.indexOf("/");
    tops.add(slash < 0 ? "" : f.slice(0, slash));
  }
  const services = [...tops].filter(d => d.length > 0 && !nonService.has(d)).sort();
  if (services.length === 0) return "_other";
  return services[0]!;
}

/** Large-PR packing: never mix two services in one packet. */
export function binPackByService(
  clusters: ClusterPayload[],
  packetBudget: number,
  nonServiceDirs: readonly string[] = DEFAULT_NON_SERVICE_DIRS,
): Packet[] {
  const nonService = new Set(nonServiceDirs);
  const groups = new Map<string, ClusterPayload[]>();
  for (const c of clusters) {
    const key = serviceFolder(c.files, nonService);
    const list = groups.get(key);
    if (list) list.push(c);
    else groups.set(key, [c]);
  }
  const keys = [...groups.keys()].sort((a, b) => {
    if (a === "_other") return 1;
    if (b === "_other") return -1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const packets: Packet[] = [];
  for (const key of keys) {
    for (const p of binPack(groups.get(key)!, packetBudget)) {
      packets.push({ ...p, id: `p${packets.length}` });
    }
  }
  return packets;
}

export const LOCAL_PACKET_SUFFIX = "-local";

export function isLocalPacketId(id: string): boolean {
  return id.endsWith(LOCAL_PACKET_SUFFIX);
}

export function passesFor(packets: Packet[]): FinderPass[] {
  const out: FinderPass[] = [];
  for (const p of packets) {
    for (const lane of p.lanes) {
      const cluster_ids = p.clusters.filter(c => c.lanes.includes(lane)).map(c => c.id);
      if (cluster_ids.length === 0) continue;
      out.push({ packet_id: p.id, lane, cluster_ids });
    }
  }
  return out;
}

function filesInDiff(diff: string): Set<string> {
  return new Set(filesFromDiff(diff).map(f => normalizeRepoPath(f.path)));
}

function clusterOnDiff(cluster: RouteCluster, diff: string): RouteCluster | null {
  const keep = filesInDiff(diff);
  const files = cluster.files.map(normalizeRepoPath).filter(f => keep.has(f));
  if (files.length === 0) return null;
  return { ...cluster, files };
}

/** Partition an oversized multi-file cluster into file groups that fit within `tokenBudget`. */
function splitOversizedPayload(
  cluster: RouteCluster,
  payload: ClusterPayload,
  diff: string,
  relmap: RelatedMap,
  candidates: Candidate[],
  opts: { tokenBudget: number; headTree?: string; pack?: StackPack; relmapFraction?: number },
): ClusterPayload[] {
  const budget = Math.max(0, Math.floor(opts.tokenBudget));
  const needsSplit = payload.tokens > budget || payload.compressed.dropped.some(d => d.reason === "budget");
  if (budget <= 0 || !needsSplit || cluster.files.length <= 1) return [payload];
  const fileSet = new Set(cluster.files.map(normalizeRepoPath));
  const clusterDiff = filterPatchByPaths(diff, p => fileSet.has(normalizeRepoPath(p)));
  const compressedTokens = new Map(payload.compressed.files.map(f => [normalizeRepoPath(f.path), f.tokens]));
  const groups: string[][] = [];
  let current: string[] = [];
  let currentTokens = 0;
  for (const rawFile of cluster.files) {
    const file = normalizeRepoPath(rawFile);
    const fTokens = compressedTokens.get(file) ?? estimateTokens(filterPatchByPaths(clusterDiff, p => normalizeRepoPath(p) === file));
    if (current.length > 0 && currentTokens + fTokens > budget) {
      groups.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(file);
    currentTokens += fTokens;
  }
  if (current.length > 0) groups.push(current);
  if (groups.length <= 1) return [payload];
  const out: ClusterPayload[] = [];
  for (let i = 0; i < groups.length; i++) {
    const sub: RouteCluster = { ...cluster, id: `${cluster.id}#${i + 1}`, files: groups[i]! };
    const p = clusterPayload(sub, diff, relmap, candidates, opts);
    if (p) out.push(p);
  }
  return out.length > 0 ? out : [payload];
}

function payloadsFor(
  clusters: readonly RouteCluster[],
  diff: string,
  relmap: RelatedMap,
  candidates: Candidate[],
  opts: { tokenBudget: number; headTree?: string; pack?: StackPack; relmapFraction?: number },
): ClusterPayload[] {
  const payloads: ClusterPayload[] = [];
  for (const cluster of clusters) {
    const p = clusterPayload(cluster, diff, relmap, candidates, opts);
    if (p) payloads.push(...splitOversizedPayload(cluster, p, diff, relmap, candidates, opts));
  }
  return payloads;
}

function packPayloads(
  payloads: ClusterPayload[],
  large: boolean,
  packetBudget: number,
  nonServiceDirs: readonly string[],
): Packet[] {
  return large ? binPackByService(payloads, packetBudget, nonServiceDirs) : binPack(payloads, packetBudget);
}

function packetsForClass(packets: Packet[], cls: "local" | "cross-cutting"): Packet[] {
  return packets
    .map(p => ({
      ...p,
      lanes: p.lanes.filter(l => (LANE_CLASS[l] ?? "cross-cutting") === cls),
    }))
    .filter(p => p.lanes.length > 0);
}

export function mulberry32(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleInPlace<T>(arr: T[], rng: () => number): void {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
}

/** Copy a packet with cluster order and each cluster's compressed files shuffled. */
export function shufflePacket(packet: Packet, rng: () => number): Packet {
  const clusters = packet.clusters.map(c => ({
    ...c,
    files: [...c.files],
    compressed: { ...c.compressed, files: [...c.compressed.files], dropped: [...c.compressed.dropped] },
    hints: [...c.hints],
  }));
  shuffleInPlace(clusters, rng);
  for (const c of clusters) {
    shuffleInPlace(c.files, rng);
    shuffleInPlace(c.compressed.files, rng);
    shuffleInPlace(c.hints, rng);
  }
  return { ...packet, clusters };
}

export type PacketRedactor = (text: string) => Promise<string>;

export interface BuildPacketsWithEgressOpts extends BuildPacketsOpts {
  denyPaths?: readonly string[];
  gitleaksConfigPath?: string | null;
  redact?: PacketRedactor;
}

const PEM_PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

function stripDeniedRelmap(map: RelatedMap, denyPaths: readonly string[]): RelatedMap {
  const out: RelatedMap = {};
  for (const [file, syms] of Object.entries(map)) {
    if (isDenied(file, denyPaths)) continue;
    out[file] = syms.map(s => ({
      ...s,
      callers: s.callers.filter(l => !isDenied(l.file, denyPaths)),
      callees: s.callees.filter(l => !isDenied(l.file, denyPaths)),
      snippets: s.snippets.filter(sn => !isDenied(sn.loc.file, denyPaths)),
    }));
  }
  return out;
}

async function defaultPacketRedact(text: string, configPath: string | null): Promise<string> {
  if (!text) return text;
  const preStripped = text.replace(PEM_PRIVATE_KEY_BLOCK_RE, "[REDACTED:private-key-pem]");
  const res = await redactWithGitleaks(preStripped, configPath);
  return res.content.replace(PEM_PRIVATE_KEY_BLOCK_RE, "[REDACTED:private-key-pem]");
}

async function redactPackets(packets: Packet[], redactFn: PacketRedactor): Promise<Packet[]> {
  const slots: Array<{ value: string; apply: (next: string) => void }> = [];
  const cloned = packets.map(packet => ({
    ...packet,
    clusters: packet.clusters.map(cluster => {
      const files = cluster.compressed.files.map(f => {
        const copy = { ...f };
        if (copy.patch.length > 0) {
          slots.push({
            value: copy.patch,
            apply: next => {
              if (next !== copy.patch) {
                copy.patch = next;
                copy.tokens = estimateTokens(next);
              }
            },
          });
        }
        return copy;
      });
      const relmap: RelatedMap = {};
      for (const [file, syms] of Object.entries(cluster.relmap)) {
        relmap[file] = syms.map(s => ({
          ...s,
          snippets: s.snippets.map(sn => {
            const copy = { ...sn };
            if (copy.text.length > 0) {
              slots.push({
                value: copy.text,
                apply: next => {
                  copy.text = next;
                },
              });
            }
            return copy;
          }),
        }));
      }
      const hints = cluster.hints.map(h => {
        const copy = { ...h };
        if (copy.title.length > 0) {
          slots.push({
            value: copy.title,
            apply: next => {
              copy.title = next;
            },
          });
        }
        if (copy.evidence.length > 0) {
          slots.push({
            value: copy.evidence,
            apply: next => {
              copy.evidence = next;
            },
          });
        }
        return copy;
      });
      return {
        ...cluster,
        compressed: { ...cluster.compressed, files },
        relmap,
        hints,
      };
    }),
  }));
  for (const packet of cloned) {
    if (!packet.staticErrors) continue;
    const errors = [...packet.staticErrors];
    packet.staticErrors = errors;
    errors.forEach((value, i) => slots.push({ value, apply: next => { errors[i] = next; } }));
  }

  if (slots.length === 0) return cloned;

  const segments = slots.map(s => s.value);
  let boundary = `\n---ORB-REDACT-BOUNDARY-${crypto.randomUUID()}---\n`;
  while (segments.some(s => s.includes(boundary))) {
    boundary = `\n---ORB-REDACT-BOUNDARY-${crypto.randomUUID()}---\n`;
  }
  const redactedJoined = await redactFn(segments.join(boundary));
  const parts = redactedJoined.split(boundary);
  const resolved = parts.length === segments.length
    ? parts
    : await Promise.all(segments.map(s => redactFn(s)));

  let anyChanged = false;
  for (let i = 0; i < slots.length; i++) {
    if (resolved[i]! !== slots[i]!.value) {
      anyChanged = true;
      slots[i]!.apply(resolved[i]!);
    }
  }
  if (!anyChanged) return cloned;

  for (const packet of cloned) {
    let packetTokens = 0;
    for (const cluster of packet.clusters) {
      cluster.compressed.total_tokens = cluster.compressed.files.reduce((s, f) => s + f.tokens, 0);
      cluster.tokens = payloadTokens(cluster.compressed, cluster.relmap, cluster.hints);
      packetTokens += cluster.tokens;
    }
    packet.tokens = packetTokens;
  }
  return cloned;
}

export async function buildPackets(opts: BuildPacketsWithEgressOpts): Promise<BuildPacketsResult> {
  const pack = opts.pack ?? goPack;
  const lanes = opts.lanes ?? [...pack.defaultLanes];
  const clusterBudget = opts.clusterBudget ?? DEFAULT_CLUSTER_BUDGET;
  const packetBudget = opts.packetBudget ?? DEFAULT_PACKET_BUDGET;
  const candidates = opts.staticCandidates ?? [];
  const large = opts.ensemble === "large";
  const nonServiceDirs = opts.nonServiceDirs ?? DEFAULT_NON_SERVICE_DIRS;
  const repoDeny = (opts.repo as { deny_paths?: readonly string[] } | undefined)?.deny_paths ?? [];
  const denyPaths = opts.denyPaths ? [...repoDeny, ...opts.denyPaths] : repoDeny;
  const redactFn: PacketRedactor = opts.redact ?? (text => defaultPacketRedact(text, opts.gitleaksConfigPath ?? null));

  let plan = opts.plan;
  if (plan == null) {
    const files = filesFromDiff(opts.diff);
    plan = await route({ files, lanes }, {
      decide: "none",
      clusterKey: pack.clusterKey,
      repo: opts.repo,
      root: opts.root,
    });
  }

  let relmap = opts.relmap;
  if (relmap == null) {
    if (opts.headTree) {
      const relOpts: RelatedOptions & { denyPaths?: readonly string[] } = {
        maxBytesPerFile: opts.maxBytesPerFile ?? DEFAULT_MAX_BYTES_PER_FILE,
        ...(denyPaths.length > 0 ? { denyPaths } : {}),
      };
      relmap = await pack.relatedContext(opts.headTree, changedRanges(opts.diff), relOpts);
    } else {
      relmap = {};
    }
  }
  relmap = stripDeniedRelmap(relmap, denyPaths);

  const payloadOpts = {
    tokenBudget: clusterBudget,
    pack,
    ...(opts.headTree != null ? { headTree: opts.headTree } : {}),
    ...(opts.relmapFraction != null ? { relmapFraction: opts.relmapFraction } : {}),
  };
  const staticErrors = (opts.staticErrors ?? []).map(e => e.trim()).filter(Boolean);
  const withStaticErrors = (packets: Packet[]): Packet[] =>
    staticErrors.length > 0 ? packets.map(p => ({ ...p, staticErrors })) : packets;
  const fullPackets = packPayloads(payloadsFor(plan.clusters, opts.diff, relmap, candidates, payloadOpts), large, packetBudget, nonServiceDirs);
  if (opts.localLaneDiff == null) {
    const packets = await redactPackets(withStaticErrors(fullPackets), redactFn);
    return { packets, passes: passesFor(packets), plan };
  }

  const crossPackets = packetsForClass(fullPackets, "cross-cutting");
  const localClusters: RouteCluster[] = [];
  for (const c of plan.clusters) {
    const scoped = clusterOnDiff(c, opts.localLaneDiff);
    if (scoped) localClusters.push(scoped);
  }
  const localPackets = packetsForClass(
    packPayloads(payloadsFor(localClusters, opts.localLaneDiff, relmap, candidates, payloadOpts), large, packetBudget, nonServiceDirs)
      .map(p => ({ ...p, id: `${p.id}${LOCAL_PACKET_SUFFIX}` })),
    "local",
  );
  const packets = await redactPackets(withStaticErrors([...crossPackets, ...localPackets]), redactFn);
  return { packets, passes: passesFor(packets), plan };
}


