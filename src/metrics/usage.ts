import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { laneFile } from "../lib/config.ts";
import type { ManifestLane } from "../lib/types.ts";
import type { QueueStore } from "../queue/store.ts";

/**
 * Map subagent sessions to manifest lane ids.
 *
 * On disk (`--session-dir`, i.e. sessionDir(cfg, job)):
 *   <session-dir>/<timestamp>_<id>.jsonl          coordinator (session header has no parentSession)
 *   <session-dir>/<timestamp>_<id>/<Name>.jsonl   subagent; basename is the task item `name`
 *
 * Usage is summed from every `message.role === "assistant"` with `message.usage`
 * and every `type === "model_usage"` entry. Fields: input, output, cacheRead+cacheWrite,
 * cost.total. If no record carries a numeric cost.total, cost_usd is null (never invented).
 *
 * Mapping, first hit wins:
 * 1. Subagent JSONL stem (or the parent `task` item `name`) equals a lane id, the
 *    lane's `lane` field, `laneFile(id)`, or a CamelCase form of the id
 *    (`sql-data` → `SqlData`, `correctness#2` → `Correctness2`), case-insensitive.
 * 2. Else unique match on (agent, model) where agent is the task item / session_init.agent
 *    and model is compared after stripping a `:thinking` suffix; either side may be a suffix
 *    of the other (`claude-opus-5-5` vs `anthropic-credits/claude-opus-5-5`).
 * 3. Else unique match on model alone the same way.
 *
 * Unmapped subagents are returned, not written as lane_runs.
 */

export type UsageTotals = {
  input_tokens: number;
  output_tokens: number;
  cache_tokens: number;
  cost_usd: number | null;
};

export type SubagentUsage = {
  name: string;
  agent: string | null;
  model: string | null;
  lane_id: string | null;
  usage: UsageTotals;
  latency_ms: number | null;
};

export type SessionUsage = {
  coordinator: UsageTotals;
  lanes: SubagentUsage[];
  unmapped: SubagentUsage[];
};

type ParsedFile = {
  path: string;
  name: string;
  parentSession: string | null;
  agent: string | null;
  model: string | null;
  usage: UsageTotals;
  latency_ms: number | null;
  taskItems: TaskItem[];
};

type TaskItem = { name: string | null; agent: string | null; model: string | null };

export async function parseSessionDir(dir: string): Promise<ParsedFile[]> {
  const files = await listJsonl(dir);
  const out: ParsedFile[] = [];
  for (const path of files) out.push(await parseJsonl(path));
  return out;
}

export async function collectSessionUsage(dir: string, lanes: ManifestLane[]): Promise<SessionUsage> {
  const files = await parseSessionDir(dir);
  const coordinators = files.filter(f => f.parentSession == null);
  const subs = files.filter(f => f.parentSession != null);
  const coordinator = sumUsages(coordinators.map(f => f.usage));
  const items = taskItemsFrom(coordinators);
  const mapped: SubagentUsage[] = [];
  const unmapped: SubagentUsage[] = [];
  for (const sub of subs) {
    const item = items.find(it => it.name != null && it.name.toLowerCase() === sub.name.toLowerCase());
    const agent = sub.agent ?? item?.agent ?? null;
    const model = sub.model ?? item?.model ?? null;
    const lane_id = matchLane(sub.name, agent, model, lanes);
    const row: SubagentUsage = { name: sub.name, agent, model, lane_id, usage: sub.usage, latency_ms: sub.latency_ms };
    if (lane_id) mapped.push(row);
    else unmapped.push(row);
  }
  return { coordinator, lanes: mapped, unmapped };
}

/**
 * Writes usage to state.db. Subagents that map to no lane (verifiers, retries under other names) are added to the
 * job's coordinator_usage row. That table has no provider, so monthSpendUsd still counts its cost_usd as billed.
 */
export function ingestSessionUsage(store: QueueStore, jobId: string, usage: SessionUsage): void {
  const overhead = sumUsages([usage.coordinator, ...usage.unmapped.map(u => u.usage)]);
  store.upsertCoordinatorUsage({
    job_id: jobId,
    input_tokens: overhead.input_tokens,
    output_tokens: overhead.output_tokens,
    cache_tokens: overhead.cache_tokens,
    cost_usd: overhead.cost_usd,
  });
  for (const lane of usage.lanes) {
    if (!lane.lane_id) continue;
    store.upsertLaneRun({
      job_id: jobId,
      lane_id: lane.lane_id,
      lane: lane.lane_id.replace(/#\d+$/, ""),
      model: lane.model,
      status: null,
      latency_ms: lane.latency_ms,
      input_tokens: lane.usage.input_tokens,
      output_tokens: lane.usage.output_tokens,
      cache_tokens: lane.usage.cache_tokens,
      cost_usd: lane.usage.cost_usd,
      raw_findings: null,
    });
  }
}

async function listJsonl(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "ENOENT") return [];
    throw e;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listJsonl(p)));
    else if (e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

async function parseJsonl(path: string): Promise<ParsedFile> {
  const text = await Bun.file(path).text();
  let parentSession: string | null = null;
  let agent: string | null = null;
  let model: string | null = null;
  let firstTs: number | null = null;
  let lastTs: number | null = null;
  const usage: Acc = { input: 0, output: 0, cache: 0, cost: 0, hasCost: false };
  const taskItems: TaskItem[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    const obj = jsonObj(parsed);
    if (!obj) continue;
    const ts = typeof obj.timestamp === "string" ? Date.parse(obj.timestamp) : NaN;
    if (Number.isFinite(ts)) {
      if (firstTs == null || ts < firstTs) firstTs = ts;
      if (lastTs == null || ts > lastTs) lastTs = ts;
    }
    if (obj.type === "session") {
      parentSession = typeof obj.parentSession === "string" ? obj.parentSession : null;
    } else if (obj.type === "session_init") {
      if (typeof obj.agent === "string") agent = obj.agent;
      if (typeof obj.resolvedModel === "string") model = obj.resolvedModel;
    } else if (obj.type === "model_usage") {
      addUsage(usage, obj.usage);
      if (typeof obj.model === "string" && !model) model = obj.model;
    } else if (obj.type === "message") {
      const msg = jsonObj(obj.message);
      if (msg?.role === "assistant") {
        addUsage(usage, msg.usage);
        if (typeof msg.model === "string" && !model) model = msg.model;
        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            const b = jsonObj(block);
            if (b?.type === "toolCall" && b.name === "task") {
              taskItems.push(...extractTaskItems(b.arguments));
            }
          }
        }
      }
    }
  }
  const latency_ms = firstTs != null && lastTs != null ? Math.max(0, lastTs - firstTs) : null;
  return { path, name: basename(path, ".jsonl"), parentSession, agent, model, usage: freezeUsage(usage), latency_ms, taskItems };
}

type Acc = { input: number; output: number; cache: number; cost: number; hasCost: boolean };

function addUsage(acc: Acc, raw: unknown): void {
  const u = jsonObj(raw);
  if (!u) return;
  if (typeof u.input === "number") acc.input += u.input;
  if (typeof u.output === "number") acc.output += u.output;
  if (typeof u.cacheRead === "number") acc.cache += u.cacheRead;
  if (typeof u.cacheWrite === "number") acc.cache += u.cacheWrite;
  const cost = jsonObj(u.cost);
  if (cost && typeof cost.total === "number") {
    acc.cost += cost.total;
    acc.hasCost = true;
  }
}

function freezeUsage(acc: Acc): UsageTotals {
  return {
    input_tokens: acc.input,
    output_tokens: acc.output,
    cache_tokens: acc.cache,
    cost_usd: acc.hasCost ? acc.cost : null,
  };
}

function sumUsages(list: UsageTotals[]): UsageTotals {
  const acc: Acc = { input: 0, output: 0, cache: 0, cost: 0, hasCost: false };
  for (const u of list) {
    acc.input += u.input_tokens;
    acc.output += u.output_tokens;
    acc.cache += u.cache_tokens;
    if (u.cost_usd != null) {
      acc.cost += u.cost_usd;
      acc.hasCost = true;
    }
  }
  return freezeUsage(acc);
}

function extractTaskItems(args: unknown): TaskItem[] {
  const a = jsonObj(args);
  if (!a) return [];
  const out: TaskItem[] = [];
  if (Array.isArray(a.tasks)) {
    for (const t of a.tasks) {
      const item = jsonObj(t);
      if (!item) continue;
      out.push({
        name: typeof item.name === "string" ? item.name : null,
        agent: typeof item.agent === "string" ? item.agent : null,
        model: typeof item.model === "string" ? item.model : null,
      });
    }
  }
  if (typeof a.name === "string" || typeof a.agent === "string" || typeof a.model === "string") {
    out.push({
      name: typeof a.name === "string" ? a.name : null,
      agent: typeof a.agent === "string" ? a.agent : null,
      model: typeof a.model === "string" ? a.model : null,
    });
  }
  return out;
}

function taskItemsFrom(coordinators: ParsedFile[]): TaskItem[] {
  const out: TaskItem[] = [];
  for (const c of coordinators) out.push(...c.taskItems);
  return out;
}

function matchLane(name: string, agent: string | null, model: string | null, lanes: ManifestLane[]): string | null {
  const run = lanes.filter(l => l.status === "run");
  const n = name.toLowerCase();
  const byName = run.filter(l => nameCandidates(l).some(c => c.toLowerCase() === n));
  if (byName.length === 1) return byName[0]!.id;
  if (byName.length > 1) return null;
  if (agent && model) {
    const both = run.filter(l => l.agent === agent && modelMatches(model, l.model));
    if (both.length === 1) return both[0]!.id;
  }
  if (model) {
    const byModel = run.filter(l => modelMatches(model, l.model));
    if (byModel.length === 1) return byModel[0]!.id;
  }
  return null;
}

function nameCandidates(lane: ManifestLane): string[] {
  const id = lane.id;
  const rest = id.includes("#") ? id.slice(id.indexOf("#") + 1) : "";
  const base = id.replace(/#.*$/, "");
  const camel =
    base
      .split(/[^a-zA-Z0-9]+/)
      .filter(Boolean)
      .map(s => s.charAt(0).toUpperCase() + s.slice(1))
      .join("") + rest;
  return [id, lane.lane, laneFile(id), camel];
}

const THINKING: Record<string, true> = {
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
};

function modelMatches(a: string, b: string | undefined): boolean {
  if (!b) return false;
  const na = stripThinking(a);
  const nb = stripThinking(b);
  return na === nb || na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`);
}

function stripThinking(model: string): string {
  const i = model.lastIndexOf(":");
  if (i <= 0) return model;
  const suffix = model.slice(i + 1);
  return THINKING[suffix] ? model.slice(0, i) : model;
}

type JsonObj = { [key: string]: unknown };

function jsonObj(v: unknown): JsonObj | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  return v as JsonObj;
}
