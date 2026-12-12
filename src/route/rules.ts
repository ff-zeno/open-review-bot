import { ROOT } from "../lib/config.ts";
import type { RepoConfig } from "../lib/types.ts";
import { resolvePackFile } from "../packs/index.ts";
import { matchesAny } from "../prepare/match.ts";
import { type ClusterDraft, type RouteRules, type TagRule } from "./types.ts";

function fail(msg: string): never {
  throw new Error(`route-rules: ${msg}`);
}

function asStringArray(v: unknown, path: string): string[] {
  if (v == null) return [];
  if (!Array.isArray(v) || v.some(x => typeof x !== "string")) fail(`${path} must be a string list`);
  return v as string[];
}

function compileRegex(raw: string, path: string): RegExp {
  try {
    return new RegExp(raw);
  } catch {
    fail(`${path} is not a valid regex: ${raw}`);
  }
}

export function parseRouteRules(raw: unknown): RouteRules {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) fail("root must be a mapping");
  const o = raw as Record<string, unknown>;
  const min_confidence = o.min_confidence == null ? 0.6 : o.min_confidence;
  if (typeof min_confidence !== "number" || !(min_confidence >= 0) || !(min_confidence <= 1)) {
    fail("min_confidence must be a number in [0, 1]");
  }
  const criticality_gate: RouteRules["criticality_gate"] = {};
  if (o.criticality_gate != null) {
    const g = o.criticality_gate;
    if (typeof g !== "object" || Array.isArray(g)) fail("criticality_gate must be a mapping of client to threshold");
    for (const [client, t] of Object.entries(g)) {
      if (client !== "jev" && client !== "openai" && client !== "mercury") {
        fail(`criticality_gate: unknown client ${client}`);
      }
      if (typeof t !== "number" || !(t >= 0) || !(t <= 1)) fail(`criticality_gate.${client} must be a number in [0, 1]`);
      criticality_gate[client] = t;
    }
  }
  const skip_globs = asStringArray(o.skip_globs, "skip_globs");
  const tinyRaw = o.tiny_change;
  let tiny_change = { max_lines: 20, lanes: ["correctness"] };
  if (tinyRaw != null) {
    if (typeof tinyRaw !== "object" || Array.isArray(tinyRaw)) fail("tiny_change must be a mapping");
    const t = tinyRaw as Record<string, unknown>;
    const max_lines = t.max_lines == null ? 20 : t.max_lines;
    if (typeof max_lines !== "number" || !Number.isFinite(max_lines) || max_lines < 0) {
      fail("tiny_change.max_lines must be a number >= 0");
    }
    tiny_change = { max_lines, lanes: asStringArray(t.lanes, "tiny_change.lanes") };
  }
  const default_code_lanes = asStringArray(o.default_code_lanes, "default_code_lanes");
  if (o.tags == null || typeof o.tags !== "object" || Array.isArray(o.tags)) fail("tags must be a mapping");
  const tagsObj = o.tags as Record<string, unknown>;
  const tags: TagRule[] = [];
  const known = new Set<string>();
  for (const name of Object.keys(tagsObj)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) fail(`invalid tag ${name}`);
    const spec = tagsObj[name];
    if (spec == null || typeof spec !== "object" || Array.isArray(spec)) fail(`tags.${name} must be a mapping`);
    const s = spec as Record<string, unknown>;
    const match = s.match === "all" || s.match === "any" ? s.match : fail(`tags.${name}.match must be all|any`);
    const globs = asStringArray(s.globs, `tags.${name}.globs`);
    const patch_regex = asStringArray(s.patch_regex, `tags.${name}.patch_regex`).map((r, i) =>
      compileRegex(r, `tags.${name}.patch_regex[${i}]`),
    );
    tags.push({ name, match, globs, patch_regex });
    known.add(name);
  }
  const frontier_tags = asStringArray(o.frontier_tags, "frontier_tags");
  for (const t of frontier_tags) {
    if (!known.has(t)) fail(`unknown frontier tag ${t}`);
  }
  const lane_map: Record<string, string[]> = {};
  if (o.lane_map != null) {
    if (typeof o.lane_map !== "object" || Array.isArray(o.lane_map)) fail("lane_map must be a mapping");
    for (const [k, v] of Object.entries(o.lane_map as Record<string, unknown>)) {
      if (!known.has(k)) fail(`lane_map: unknown tag ${k}`);
      lane_map[k] = asStringArray(v, `lane_map.${k}`);
    }
  }
  const lane_if_any: Record<string, string[]> = {};
  if (o.lane_if_any != null) {
    if (typeof o.lane_if_any !== "object" || Array.isArray(o.lane_if_any)) fail("lane_if_any must be a mapping");
    for (const [k, v] of Object.entries(o.lane_if_any as Record<string, unknown>)) {
      lane_if_any[k] = asStringArray(v, `lane_if_any.${k}`);
    }
  }
  const always: RouteRules["always"] = {};
  if (o.always != null) {
    if (typeof o.always !== "object" || Array.isArray(o.always)) fail("always must be a mapping");
    for (const [lane, spec] of Object.entries(o.always as Record<string, unknown>)) {
      if (spec == null || typeof spec !== "object" || Array.isArray(spec)) fail(`always.${lane} must be a mapping`);
      const s = spec as Record<string, unknown>;
      const except_tags = asStringArray(s.except_tags, `always.${lane}.except_tags`);
      for (const t of except_tags) {
        if (!known.has(t)) fail(`always.${lane}.except_tags: unknown tag ${t}`);
      }
      if (s.except_generated != null && typeof s.except_generated !== "boolean") {
        fail(`always.${lane}.except_generated must be a boolean`);
      }
      if (s.except_tiny != null && typeof s.except_tiny !== "boolean") {
        fail(`always.${lane}.except_tiny must be a boolean`);
      }
      if (s.require_surface != null && typeof s.require_surface !== "boolean") {
        fail(`always.${lane}.require_surface must be a boolean`);
      }
      always[lane] = {
        except_tags,
        except_generated: s.except_generated === true,
        except_tiny: s.except_tiny === true,
        require_surface: s.require_surface === true,
      };
    }
  }
  const surface: RouteRules["surface"] = { tags: [], globs: [], patch_regex: [] };
  if (o.surface != null) {
    if (typeof o.surface !== "object" || Array.isArray(o.surface)) fail("surface must be a mapping");
    const s = o.surface as Record<string, unknown>;
    surface.tags = asStringArray(s.tags, "surface.tags");
    for (const t of surface.tags) {
      if (!known.has(t)) fail(`surface.tags: unknown tag ${t}`);
    }
    surface.globs = asStringArray(s.globs, "surface.globs");
    surface.patch_regex = asStringArray(s.patch_regex, "surface.patch_regex").map((r, i) =>
      compileRegex(r, `surface.patch_regex[${i}]`),
    );
  }
  return {
    min_confidence,
    criticality_gate,
    skip_globs,
    tiny_change,
    default_code_lanes,
    frontier_tags,
    tags,
    lane_map,
    lane_if_any,
    always,
    surface,
  };
}

export async function loadRouteRules(repo: Pick<RepoConfig, "name" | "pack">, root = ROOT): Promise<RouteRules> {
  return loadRouteRulesFile(resolvePackFile(root, repo, "route-rules.yml"));
}

export async function loadRouteRulesFile(path: string): Promise<RouteRules> {
  return parseRouteRules(Bun.YAML.parse(await Bun.file(path).text()));
}

export interface RuleHit {
  tags: string[];
  generated: boolean;
  tiny: boolean;
  decided: boolean;
}

function patchBlob(draft: ClusterDraft): string {
  let out = "";
  for (const f of draft.files) {
    if (f.patch) out += f.patch;
  }
  return out;
}

function tagMatches(rule: TagRule, draft: ClusterDraft, keep: ClusterDraft["files"]): boolean {
  if (rule.match === "all") {
    if (keep.length === 0) return false;
    return keep.every(f => matchesAny(f.path, rule.globs));
  }
  if (rule.globs.length > 0 && keep.some(f => matchesAny(f.path, rule.globs))) return true;
  if (rule.patch_regex.length === 0) return false;
  const blob = patchBlob(draft);
  if (blob.length === 0) return false;
  return rule.patch_regex.some(re => re.test(blob));
}

export function tagCluster(draft: ClusterDraft, rules: RouteRules): RuleHit {
  const keep = draft.files.filter(f => !matchesAny(f.path, rules.skip_globs));
  if (draft.files.length > 0 && keep.length === 0) {
    return { tags: [], generated: true, tiny: false, decided: true };
  }
  const exclusive: string[] = [];
  const any: string[] = [];
  for (const rule of rules.tags) {
    if (!tagMatches(rule, draft, keep)) continue;
    if (rule.match === "all") exclusive.push(rule.name);
    else any.push(rule.name);
  }
  const tags = exclusive.length > 0 ? exclusive.slice(0, 1) : any;
  const lines = draft.added + draft.removed;
  const tiny = tags.length === 0 && rules.tiny_change.max_lines > 0 && lines <= rules.tiny_change.max_lines;
  return { tags, generated: false, tiny, decided: tags.length > 0 || tiny };
}


export function hasSurface(tags: string[], draft: ClusterDraft, rules: RouteRules): boolean {
  if (tags.some(t => rules.surface.tags.includes(t))) return true;
  if (draft.files.some(f => matchesAny(f.path, rules.surface.globs))) return true;
  const blob = patchBlob(draft);
  if (blob.length === 0) return false;
  return rules.surface.patch_regex.some(re => re.test(blob));
}

function applyAlways(
  selected: Set<string>,
  tags: string[],
  rules: RouteRules,
  allLanes: string[],
  opts: { tiny?: boolean; generated?: boolean },
  surface: boolean,
): void {
  for (const [lane, pol] of Object.entries(rules.always)) {
    if (!allLanes.includes(lane)) continue;
    if (pol.except_generated && opts.generated) continue;
    if (pol.except_tiny && opts.tiny && tags.length === 0) continue;
    if (pol.except_tags.some(t => tags.includes(t))) continue;
    if (pol.require_surface && !surface) continue;
    selected.add(lane);
  }
}

export function lanesFor(
  tags: string[],
  draft: ClusterDraft,
  rules: RouteRules,
  allLanes: string[],
  opts?: { tiny?: boolean; generated?: boolean },
): { lanes: string[]; frontier: boolean; surface: boolean } {
  const surface = hasSurface(tags, draft, rules);
  if (opts?.generated) return { lanes: [], frontier: false, surface };
  const selected = new Set<string>();
  const exclusive = tags.length === 1 && (tags[0] === "docs-only" || tags[0] === "tests-only");
  if (opts?.tiny && tags.length === 0) {
    for (const l of rules.tiny_change.lanes) {
      if (allLanes.includes(l)) selected.add(l);
    }
    for (const [lane, globs] of Object.entries(rules.lane_if_any)) {
      if (!allLanes.includes(lane)) continue;
      if (draft.files.some(f => matchesAny(f.path, globs))) selected.add(lane);
    }
    applyAlways(selected, tags, rules, allLanes, { tiny: true }, surface);
    return { lanes: allLanes.filter(l => selected.has(l)), frontier: false, surface };
  }
  for (const t of tags) {
    for (const l of rules.lane_map[t] ?? []) {
      if (allLanes.includes(l)) selected.add(l);
    }
  }
  if (!exclusive || tags[0] === "tests-only") {
    for (const l of rules.default_code_lanes) {
      if (allLanes.includes(l)) selected.add(l);
    }
  }
  if (!(exclusive && tags[0] === "docs-only")) {
    for (const [lane, globs] of Object.entries(rules.lane_if_any)) {
      if (!allLanes.includes(lane)) continue;
      if (draft.files.some(f => matchesAny(f.path, globs))) selected.add(lane);
    }
  }
  applyAlways(selected, tags, rules, allLanes, opts ?? {}, surface);
  const frontier = tags.some(t => rules.frontier_tags.includes(t));
  return { lanes: allLanes.filter(l => selected.has(l)), frontier, surface };
}

export function skipReason(args: {
  lane: string;
  decided_by: string;
  tags: string[];
  generated?: boolean;
  tiny?: boolean;
  surface?: boolean;
}): string {
  if (args.generated) return "generated or lock files";
  if (args.tiny && args.tags.length === 0) return "tiny isolated change";
  if (args.tags.length === 1 && args.tags[0] === "docs-only") return "docs-only";
  if (args.tags.length === 1 && args.tags[0] === "tests-only") return "tests-only";
  if (args.lane === "docs-kb" && !args.surface) {
    return "internal-only; no public API, config, CLI, env, scripts, handlers, or proto";
  }
  const tagList = args.tags.length > 0 ? args.tags.join(",") : "none";
  return `${args.decided_by}: tags [${tagList}] do not select ${args.lane}`;
}
