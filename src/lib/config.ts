import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { AgentRunnerKind, GlobalConfig, HttpConfig, Identity, LaneConfig, PackName, PipelineKind, RepoConfig, RunnerConfig, StageModelPick, StageRouting, Thinking, TriageConfig, TriageThresholds } from "./types.ts";

/** open-review-bot repository root (this file is src/lib/config.ts). */
export const ROOT = resolve(import.meta.dir, "../..");

const THINKING: Record<string, true> = { off: true, minimal: true, low: true, medium: true, high: true, xhigh: true, max: true };
const RUNNERS: Record<string, true> = { "claude-code": true, omp: true, codex: true, antigravity: true, "direct-api": true };
const REPO_KEYS: Record<string, true> = {
  base_branches: true, clone_url: true, pack: true, max_inline: true,
  gitleaks_config: true, deny_paths: true, sensitive_paths: true, lanes: true, static: true,
  review_status: true, flux_review_status: true, release_base: true, release_head: true,
};
const LANE_KEYS: Record<string, true> = { triggers: true, exclude: true };

class ConfigError extends Error {
  override name = "ConfigError";
}

function fail(file: string, msg: string): never {
  throw new ConfigError(`${file}: ${msg}`);
}

async function readYaml(path: string): Promise<unknown> {
  return Bun.YAML.parse(await Bun.file(path).text());
}

export function resolveGlobalConfigPath(root = ROOT): string {
  const primary = join(root, "config/open-review-bot.yml");
  if (existsSync(primary)) return primary;
  const legacy = join(root, "config/flux-review.yml");
  if (existsSync(legacy)) return legacy;
  const example = join(root, "config/open-review-bot.example.yml");
  if (existsSync(example)) return example;
  return primary;
}

export async function loadGlobalConfig(root = ROOT): Promise<GlobalConfig> {
  const file = resolveGlobalConfigPath(root);
  const raw = (await readYaml(file)) as Omit<GlobalConfig, "root">;
  if (raw.mode !== "shadow" && raw.mode !== "live") fail(file, `mode must be shadow|live, got ${raw.mode}`);
  if (raw.omp?.coordinator_thinking != null && !THINKING[raw.omp.coordinator_thinking])
    fail(file, `omp.coordinator_thinking invalid: ${raw.omp.coordinator_thinking}`);
  const v2_profile = raw.omp?.v2_profile ?? raw.runner?.omp?.profile ?? "open-review-bot";
  if (typeof v2_profile !== "string" || !/^[a-zA-Z0-9_-]+$/.test(v2_profile))
    fail(file, "omp.v2_profile must be a named profile");
  if (!(raw.concurrency >= 1)) fail(file, "concurrency must be >= 1");
  raw.omp_process_limit = parseBoundedInt(file, "omp_process_limit", raw.omp_process_limit, 1, 1024, 14);
  raw.tool_memory_max_mb = parseBoundedInt(file, "tool_memory_max_mb", raw.tool_memory_max_mb, 1, 1_048_576, 5120);
  const work_dir = isAbsolute(raw.work_dir) ? raw.work_dir : join(root, raw.work_dir);
  const state_db = isAbsolute(raw.state_db) ? raw.state_db : join(root, raw.state_db);
  const pipeline = parsePipeline(file, raw.pipeline);
  const stages = validateStages(file, raw.stages);
  const retention = parseRetention(file, raw.retention);
  const stale_review = parseStaleReview(file, raw.stale_review);
  const runner = parseRunnerConfig(file, raw.runner, raw.omp);
  const github = parseGithubConfig(file, raw.github, raw.infisical);
  return {
    ...raw,
    mention_handle: parseMentionHandle(file, raw.mention_handle),
    review_since: parseReviewSince(file, raw.review_since),
    runner,
    github,
    omp: { binary: raw.omp?.binary ?? runner.omp?.binary ?? "omp", profile: raw.omp?.profile, v2_profile, coordinator_model: raw.omp?.coordinator_model, coordinator_thinking: raw.omp?.coordinator_thinking ?? null },
    root,
    work_dir,
    state_db,
    pipeline,
    stages,
    auto_review: parseAutoReview(file, raw.auto_review),
    stale_review,
    http: parseHttp(file, raw.http),
    identities: parseIdentities(file, raw.identities, process.env),
    retention,
  };
}

function parseRunnerKind(file: string, at: string, raw: unknown): AgentRunnerKind {
  if (typeof raw !== "string" || !RUNNERS[raw]) {
    fail(file, `${at} must be one of ${Object.keys(RUNNERS).join("|")}, got ${String(raw)}`);
  }
  return raw as AgentRunnerKind;
}

function parseRunnerConfig(file: string, raw: unknown, legacyOmp?: GlobalConfig["omp"]): RunnerConfig {
  if (raw == null) {
    return {
      default: "claude-code",
      omp: legacyOmp ? { binary: legacyOmp.binary, profile: legacyOmp.v2_profile } : undefined,
    };
  }
  const o = asRecord(file, "runner", raw);
  allowedKeys(file, "runner", o, ["default", "claude_code", "omp", "codex", "antigravity", "direct_api"]);
  const dflt = o.default == null ? "claude-code" : parseRunnerKind(file, "runner.default", o.default);
  const out: RunnerConfig = { default: dflt };
  if (o.claude_code != null) {
    const c = asRecord(file, "runner.claude_code", o.claude_code);
    allowedKeys(file, "runner.claude_code", c, ["binary", "use_api_key"]);
    if (c.use_api_key != null && typeof c.use_api_key !== "boolean") fail(file, "runner.claude_code.use_api_key must be a boolean");
    out.claude_code = { binary: typeof c.binary === "string" ? c.binary : undefined, use_api_key: c.use_api_key === true };
  }
  if (o.omp != null) {
    const c = asRecord(file, "runner.omp", o.omp);
    allowedKeys(file, "runner.omp", c, ["binary", "profile"]);
    out.omp = {
      binary: typeof c.binary === "string" ? c.binary : undefined,
      profile: typeof c.profile === "string" ? c.profile : undefined,
    };
  } else if (legacyOmp) {
    out.omp = { binary: legacyOmp.binary, profile: legacyOmp.v2_profile };
  }
  if (o.codex != null) {
    const c = asRecord(file, "runner.codex", o.codex);
    allowedKeys(file, "runner.codex", c, ["binary"]);
    out.codex = { binary: typeof c.binary === "string" ? c.binary : undefined };
  }
  if (o.antigravity != null) {
    const c = asRecord(file, "runner.antigravity", o.antigravity);
    allowedKeys(file, "runner.antigravity", c, ["binary"]);
    out.antigravity = { binary: typeof c.binary === "string" ? c.binary : undefined };
  }
  if (o.direct_api != null) {
    const c = asRecord(file, "runner.direct_api", o.direct_api);
    allowedKeys(file, "runner.direct_api", c, ["max_turns"]);
    out.direct_api = { max_turns: parseBoundedInt(file, "runner.direct_api.max_turns", c.max_turns, 1, 50, 12) };
  }
  return out;
}

function parseGithubConfig(
  file: string,
  raw: unknown,
  legacyInfisical?: GlobalConfig["infisical"],
): { app_id_env: string; private_key_env: string } {
  if (raw == null) {
    return {
      app_id_env: legacyInfisical?.github_app_id_env ?? "GITHUB_APP_ID",
      private_key_env: legacyInfisical?.github_app_private_key_env ?? "GITHUB_APP_PRIVATE_KEY",
    };
  }
  const o = asRecord(file, "github", raw);
  allowedKeys(file, "github", o, ["app_id_env", "private_key_env"]);
  return {
    app_id_env: typeof o.app_id_env === "string" && o.app_id_env ? o.app_id_env : "GITHUB_APP_ID",
    private_key_env: typeof o.private_key_env === "string" && o.private_key_env ? o.private_key_env : "GITHUB_APP_PRIVATE_KEY",
  };
}

function parseAutoReview(file: string, raw: unknown): boolean {
  if (raw == null) return false;
  if (typeof raw !== "boolean") fail(file, "auto_review must be true|false");
  return raw;
}
function parseStaleReview(file: string, raw: unknown): { max_commits: number; max_lines: number } {
  const o = raw == null ? {} : asRecord(file, "stale_review", raw);
  allowedKeys(file, "stale_review", o, ["max_commits", "max_lines"]);
  return {
    max_commits: parseBoundedInt(file, "stale_review.max_commits", o.max_commits, 0, 1_000_000, 3),
    max_lines: parseBoundedInt(file, "stale_review.max_lines", o.max_lines, 0, 10_000_000, 100),
  };
}


const LOOPBACK_HOSTS: Record<string, true> = { "127.0.0.1": true, "::1": true, localhost: true };

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS[host] === true;
}

/** `http:` block. Defaults bind loopback; a public origin is mandatory unless explicit dev mode. */
export function parseHttp(file: string, raw: unknown): HttpConfig | null {
  if (raw == null) return null;
  const o = asRecord(file, "http", raw);
  allowedKeys(file, "http", o, ["listen", "public_origin", "dev_insecure_http", "session_ttl_s", "max_body_bytes", "max_active_pre_pr"]);
  const listen = o.listen ?? "127.0.0.1:8787";
  const m = typeof listen === "string" ? /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/.exec(listen) : null;
  if (!m) fail(file, `http.listen must be host:port, got ${String(listen)}`);
  const hostname = m[1]!.replace(/^\[|\]$/g, "");
  const port = Number(m[2]);
  if (!(port >= 1 && port <= 65535)) fail(file, "http.listen port must be 1..65535");
  const dev = o.dev_insecure_http ?? false;
  if (typeof dev !== "boolean") fail(file, "http.dev_insecure_http must be true|false");
  const loopback = isLoopbackHost(hostname);
  let origin: URL;
  if (o.public_origin == null) {
    if (!dev) fail(file, "http.public_origin is required unless http.dev_insecure_http is true");
    origin = new URL(`http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}`);
  } else {
    try { origin = new URL(String(o.public_origin)); } catch { fail(file, "http.public_origin must be an absolute URL"); }
    if (origin.pathname !== "/" || origin.search || origin.hash || origin.username || origin.password) fail(file, "http.public_origin must be a bare origin");
  }
  if (dev) {
    if (!loopback) fail(file, "http.dev_insecure_http requires a loopback http.listen host");
  } else if (origin.protocol !== "https:") {
    fail(file, "http.public_origin must be https:// outside dev_insecure_http");
  }
  return {
    hostname,
    port,
    public_origin: origin.origin,
    dev_insecure_http: dev,
    session_ttl_s: parseBoundedInt(file, "http.session_ttl_s", o.session_ttl_s, 60, 7 * 86400, 43200),
    max_body_bytes: parseBoundedInt(file, "http.max_body_bytes", o.max_body_bytes, 512, 1 << 20, 16384),
    max_active_pre_pr: parseBoundedInt(file, "http.max_active_pre_pr", o.max_active_pre_pr, 1, 10000, 20),
  };
}

/** `identities:` list. Only token hashes are configured; plaintext tokens never enter config. */
export function parseIdentities(file: string, raw: unknown, env: Record<string, string | undefined>): Identity[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) fail(file, "identities must be a list");
  const out: Identity[] = [];
  const names: Record<string, true> = {};
  const hashes: Record<string, true> = {};
  raw.forEach((entry, i) => {
    const at = `identities[${i}]`;
    const o = asRecord(file, at, entry);
    allowedKeys(file, at, o, ["name", "token_sha256", "token_sha256_env", "repos"]);
    if (typeof o.name !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(o.name)) fail(file, `${at}.name must be 1-64 of [A-Za-z0-9._-]`);
    if (names[o.name]) fail(file, `${at}.name duplicate ${o.name}`);
    names[o.name] = true;
    if ((o.token_sha256 == null) === (o.token_sha256_env == null)) fail(file, `${at} needs exactly one of token_sha256, token_sha256_env`);
    let hash: unknown = o.token_sha256;
    if (o.token_sha256_env != null) {
      if (typeof o.token_sha256_env !== "string") fail(file, `${at}.token_sha256_env must be an env var name`);
      hash = env[o.token_sha256_env];
      if (hash == null) fail(file, `${at}.token_sha256_env ${o.token_sha256_env} is not set`);
    }
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash.trim().toLowerCase())) fail(file, `${at} token hash must be 64 hex characters`);
    const token_sha256 = hash.trim().toLowerCase();
    if (hashes[token_sha256]) fail(file, `${at} token hash duplicates another identity`);
    hashes[token_sha256] = true;
    const reposRaw = asRecord(file, `${at}.repos`, o.repos);
    const repos: Identity["repos"] = {};
    for (const [repo, perms] of Object.entries(reposRaw)) {
      if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) fail(file, `${at}.repos key must be owner/name, got ${repo}`);
      if (!Array.isArray(perms) || perms.some(p => p !== "read" && p !== "submit")) fail(file, `${at}.repos.${repo} must list read and/or submit`);
      const read = perms.includes("read");
      // Submit without read is inert: a submitter must be able to read what it creates.
      repos[repo] = { read, submit: read && perms.includes("submit") };
    }
    out.push({ name: o.name, token_sha256, repos });
  });
  return out;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export async function loadRepos(root = ROOT): Promise<Map<string, RepoConfig>> {
  const primary = join(root, "config/repos.yml");
  const example = join(root, "config/repos.example.yml");
  const file = existsSync(primary) ? primary : existsSync(example) ? example : primary;
  const raw = (await readYaml(file)) as {
    repos: Record<string, Omit<RepoConfig, "name" | "pack"> & { pack?: unknown; static?: unknown }>;
  };
  const out = new Map<string, RepoConfig>();
  for (const [name, r] of Object.entries(raw.repos ?? {})) {
    if (!/^[^/]+\/[^/]+$/.test(name)) fail(file, `repo key must be owner/name: ${name}`);
    for (const k of Object.keys(r)) {
      if (!REPO_KEYS[k]) fail(file, `${name}: unknown field ${k}`);
    }
    if (r.review_status != null && typeof r.review_status !== "boolean") {
      fail(file, `${name}: review_status must be true|false`);
    }
    if (r.flux_review_status != null && typeof r.flux_review_status !== "boolean") {
      fail(file, `${name}: flux_review_status must be true|false`);
    }
    if (r.release_base != null && typeof r.release_base !== "string") fail(file, `${name}: release_base must be a string`);
    if (r.release_head != null && typeof r.release_head !== "string") fail(file, `${name}: release_head must be a string`);
    const pack = parsePack(file, name, r.pack);
    validateRepoStatic(file, name, r.static);
    if (r.sensitive_paths != null && (!Array.isArray(r.sensitive_paths) || r.sensitive_paths.some(p => typeof p !== "string" || !isRepoRelPath(p)))) {
      fail(file, `${name}: sensitive_paths must be repo-relative path globs`);
    }
    for (const [lane, l] of Object.entries(r.lanes ?? {})) validateLane(file, name, lane, l);
    out.set(name, { ...r, name, pack, deny_paths: r.deny_paths ?? [], sensitive_paths: r.sensitive_paths ?? [] });
  }
  return out;
}

function validateLane(file: string, repo: string, lane: string, l: LaneConfig): void {
  const at = `${repo} lane ${lane}`;
  if (!/^[a-z][a-z0-9-]*$/.test(lane)) fail(file, `${at}: invalid lane name`);
  for (const k of Object.keys(l)) {
    if (!LANE_KEYS[k]) fail(file, `${at}: unknown field ${k}`);
  }
  if (!Array.isArray(l.triggers) || l.triggers.length === 0) fail(file, `${at}: triggers required`);
}

function parsePack(file: string, repo: string, raw: unknown): PackName {
  if (raw == null || raw === "") fail(file, `${repo}: pack required`);
  if (raw !== "go" && raw !== "react-ts") fail(file, `${repo}: pack must be go|react-ts, got ${String(raw)}`);
  return raw;
}

function isRepoRelPath(s: string): boolean {
  if (s.length === 0 || isAbsolute(s)) return false;
  return s.split("/").every(p => p.length > 0 && p !== "." && p !== "..");
}

/** Optional per-repo `static: { rule_pack, deadcode_modules }`. Shape lives on RepoConfig once types.ts is updated. */
function validateRepoStatic(file: string, repo: string, raw: unknown): void {
  if (raw == null) return;
  if (typeof raw !== "object" || Array.isArray(raw)) fail(file, `${repo}: static must be a mapping`);
  const keys = Object.keys(raw);
  for (const k of keys) {
    if (k !== "rule_pack" && k !== "deadcode_modules") fail(file, `${repo}: static unknown field ${k}`);
  }
  if (!("rule_pack" in raw)) fail(file, `${repo}: static.rule_pack required`);
  if (!("deadcode_modules" in raw)) fail(file, `${repo}: static.deadcode_modules required`);
  const pack = raw.rule_pack;
  if (typeof pack !== "string" || !isRepoRelPath(pack)) fail(file, `${repo}: static.rule_pack must be a repo-relative directory`);
  const mods = raw.deadcode_modules;
  if (!Array.isArray(mods)) fail(file, `${repo}: static.deadcode_modules must be a list`);
  for (const m of mods) {
    if (typeof m !== "string" || (m !== "." && !isRepoRelPath(m))) fail(file, `${repo}: static.deadcode_modules entries must be repo-relative directories`);
  }
}

const ROUTE_MODELS: Record<string, true> = {
  "rules+jev": true,
  rules: true,
  jev: true,
  openai: true,
};

function parsePipeline(file: string, raw: unknown): PipelineKind {
  if (raw == null) return "v2";
  if (raw !== "v1" && raw !== "v2") fail(file, `pipeline must be v1|v2, got ${String(raw)}`);
  return raw;
}

function asRecord(file: string, at: string, raw: unknown): Record<string, unknown> {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) fail(file, `${at} must be a mapping`);
  return raw as Record<string, unknown>;
}

function allowedKeys(file: string, at: string, raw: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) fail(file, `${at} unknown field ${key}`);
  }
}

function parseThinking(file: string, at: string, raw: unknown): Thinking | null {
  if (raw == null) return null;
  if (typeof raw !== "string" || !THINKING[raw]) fail(file, `${at}: thinking invalid: ${String(raw)}`);
  return raw as Thinking;
}

function parseProviderModel(file: string, at: string, raw: unknown): string {
  if (typeof raw !== "string" || !/^[^/]+\/.+$/.test(raw)) fail(file, `${at}: model must be provider/id, got ${String(raw)}`);
  return raw;
}

function parseStagePick(file: string, at: string, raw: unknown): StageModelPick {
  const o = asRecord(file, at, raw);
  allowedKeys(file, at, o, ["model", "thinking", "runner"]);
  return {
    model: parseProviderModel(file, at, o.model),
    thinking: parseThinking(file, at, o.thinking),
    ...(o.runner != null ? { runner: parseRunnerKind(file, `${at}.runner`, o.runner) } : {}),
  };
}

function parseFallbacks(file: string, at: string, raw: unknown): StageModelPick[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) fail(file, `${at}: fallbacks must be a list`);
  return raw.map((row, i) => parseStagePick(file, `${at}[${i}]`, row));
}

function parseNamedStage(
  file: string,
  name: string,
  raw: unknown,
): { model: string; thinking: Thinking | null; runner?: AgentRunnerKind; fallbacks: StageModelPick[] } {
  const o = asRecord(file, `stages.${name}`, raw);
  allowedKeys(file, `stages.${name}`, o, [
    "model", "thinking", "runner", "fallbacks",
    ...(name === "verify" ? ["concurrency", "timeout_s", "retries", "low_nit_min_models", "memory_line_window", "memory_title_jaccard"] : []),
  ]);
  return {
    model: parseProviderModel(file, `stages.${name}`, o.model),
    thinking: parseThinking(file, `stages.${name}`, o.thinking),
    ...(o.runner != null ? { runner: parseRunnerKind(file, `stages.${name}.runner`, o.runner) } : {}),
    fallbacks: parseFallbacks(file, `stages.${name}.fallbacks`, o.fallbacks),
  };
}

function parseBoundedInt(file: string, at: string, raw: unknown, min: number, max: number, dflt: number): number {
  if (raw == null) return dflt;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    fail(file, `${at} must be an integer ${min}..${max}, got ${String(raw)}`);
  }
  return raw;
}

function parseBoundedNumber(file: string, at: string, raw: unknown, min: number, max: number, dflt: number): number {
  if (raw == null) return dflt;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || raw > max) {
    fail(file, `${at} must be a number ${min}..${max}, got ${String(raw)}`);
  }
  return raw;
}

function parseIntMap(file: string, at: string, raw: unknown, min: number, max: number): Record<string, number> | undefined {
  if (raw == null) return undefined;
  const o = asRecord(file, at, raw);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(o)) out[k] = parseBoundedInt(file, `${at}.${k}`, v, min, max, min);
  return out;
}

function parseStringList(file: string, at: string, raw: unknown): string[] | undefined {
  if (raw == null) return undefined;
  if (!Array.isArray(raw) || raw.some(v => typeof v !== "string")) fail(file, `${at} must be a list of strings`);
  return raw as string[];
}

function parseRetention(file: string, raw: unknown): GlobalConfig["retention"] {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) fail(file, "retention is required");
  const o = raw as Record<string, unknown>;
  return {
    run_days: parseBoundedInt(file, "retention.run_days", o.run_days, 1, 365, 7),
    work_size_cap_gb: parseBoundedInt(file, "retention.work_size_cap_gb", o.work_size_cap_gb, 1, 10_000, 20),
    abandon_hours: parseBoundedInt(file, "retention.abandon_hours", o.abandon_hours, 1, 720, 24),
  };
}


function parseMentionHandle(file: string, raw: unknown): string {
  if (raw == null || raw === "") return "open-review-bot";
  if (typeof raw !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(raw)) {
    fail(file, `mention_handle must be a GitHub login, got ${String(raw)}`);
  }
  return raw;
}

function parseReviewSince(file: string, raw: unknown): string | null {
  if (raw == null || raw === "") return null;
  if (typeof raw !== "string" || !Number.isFinite(Date.parse(raw))) {
    fail(file, `review_since must be an ISO-8601 timestamp, got ${String(raw)}`);
  }
  return raw;
}

function parseExtraModels(file: string, raw: unknown): StageModelPick[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) fail(file, "stages.finders.extra_models must be a list");
  return raw.map((row, i) => parseStagePick(file, `stages.finders.extra_models[${i}]`, row));
}



const TRIAGE_THRESHOLDS: TriageThresholds = {
  compact_max_files: 10, compact_max_lines: 300, full_min_files: 40, full_min_lines: 2000, lane_threshold: 0.35,
};

function parseProbability(file: string, at: string, raw: unknown, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1) fail(file, `${at} must be a probability 0..1`);
  return raw;
}

function parseTriageThresholds(file: string, at: string, o: Record<string, unknown>, defaults: TriageThresholds): TriageThresholds {
  const out = {
    compact_max_files: parseBoundedInt(file, `${at}.compact_max_files`, o.compact_max_files, 0, 1000000, defaults.compact_max_files),
    compact_max_lines: parseBoundedInt(file, `${at}.compact_max_lines`, o.compact_max_lines, 0, 100000000, defaults.compact_max_lines),
    full_min_files: parseBoundedInt(file, `${at}.full_min_files`, o.full_min_files, 1, 1000000, defaults.full_min_files),
    full_min_lines: parseBoundedInt(file, `${at}.full_min_lines`, o.full_min_lines, 1, 100000000, defaults.full_min_lines),
    lane_threshold: parseProbability(file, `${at}.lane_threshold`, o.lane_threshold, defaults.lane_threshold),
  };
  if (out.compact_max_files >= out.full_min_files || out.compact_max_lines >= out.full_min_lines) fail(file, `${at}: compact limits must be below full limits`);
  return out;
}

function parseTriage(file: string, raw: unknown): TriageConfig {
  const at = "stages.triage";
  const o = raw === undefined ? {} : asRecord(file, at, raw);
  allowedKeys(file, at, o, ["enabled", ...Object.keys(TRIAGE_THRESHOLDS), "critical_behavior_threshold", "master"]);
  if (o.enabled !== undefined && typeof o.enabled !== "boolean") fail(file, `${at}.enabled must be boolean`);
  const master = o.master === undefined ? {} : asRecord(file, `${at}.master`, o.master);
  allowedKeys(file, `${at}.master`, master, Object.keys(TRIAGE_THRESHOLDS));
  return {
    ...parseTriageThresholds(file, at, o, TRIAGE_THRESHOLDS),
    enabled: o.enabled !== false,
    critical_behavior_threshold: parseProbability(file, `${at}.critical_behavior_threshold`, o.critical_behavior_threshold, 0.9),
    master: parseTriageThresholds(file, `${at}.master`, master, { compact_max_files: 7, compact_max_lines: 200, full_min_files: 30, full_min_lines: 1500, lane_threshold: 0.2 }),
  };
}

function validateStages(file: string, raw: unknown): StageRouting {
  const o = asRecord(file, "stages", raw);
  allowedKeys(file, "stages", o, ["triage", "route", "finders", "merge", "verify", "orchestrate"]);
  if (!("route" in o)) fail(file, "stages.route required");
  if (!("finders" in o)) fail(file, "stages.finders required");
  if (!("merge" in o)) fail(file, "stages.merge required");
  if (!("verify" in o)) fail(file, "stages.verify required");
  if (!("orchestrate" in o)) fail(file, "stages.orchestrate required");

  const routeObj = asRecord(file, "stages.route", o.route);
  allowedKeys(file, "stages.route", routeObj, ["model", "thinking", "fallbacks"]);
  if (typeof routeObj.model !== "string" || !ROUTE_MODELS[routeObj.model]) {
    fail(file, `stages.route.model must be rules+jev|rules|jev|openai, got ${String(routeObj.model)}`);
  }
  const findersObj = asRecord(file, "stages.finders", o.finders);
  allowedKeys(file, "stages.finders", findersObj, [
    "models", "extra_models", "frontier", "timeout_s", "idle_timeout_s", "concurrency", "max_output_tokens",
    "provider_concurrency", "timeout_overrides", "large_packet_threshold", "frontier_packet_cap",
    "deepseek_token_budget", "relmap_fraction", "prepare_timeout_min", "cost_ceiling_usd", "non_service_dirs",
    "claude_code_on_credit_exhaustion",
  ]);
  const rollover = findersObj.claude_code_on_credit_exhaustion;
  if (rollover !== undefined && typeof rollover !== "boolean") fail(file, "stages.finders.claude_code_on_credit_exhaustion must be boolean");
  if (!Array.isArray(findersObj.models) || findersObj.models.length === 0) {
    fail(file, "stages.finders.models must be a non-empty list");
  }
  let frontier: StageRouting["finders"]["frontier"] = null;
  if (findersObj.frontier != null) {
    const frontierObj = asRecord(file, "stages.finders.frontier", findersObj.frontier);
    allowedKeys(file, "stages.finders.frontier", frontierObj, ["model", "thinking", "fallbacks"]);
    frontier = {
      model: parseProviderModel(file, "stages.finders.frontier", frontierObj.model),
      thinking: parseThinking(file, "stages.finders.frontier", frontierObj.thinking),
      fallbacks: parseFallbacks(file, "stages.finders.frontier.fallbacks", frontierObj.fallbacks),
    };
  }

  const verifyRaw = asRecord(file, "stages.verify", o.verify);
  return {
    triage: parseTriage(file, o.triage),
    route: {
      model: routeObj.model,
      thinking: parseThinking(file, "stages.route", routeObj.thinking),
      fallbacks: parseFallbacks(file, "stages.route.fallbacks", routeObj.fallbacks),
    },
    finders: {
      models: findersObj.models.map((row, i) => parseStagePick(file, `stages.finders.models[${i}]`, row)),
      extra_models: parseExtraModels(file, findersObj.extra_models),
      claude_code_on_credit_exhaustion: rollover === true,
      frontier,
      timeout_s: parseBoundedInt(file, "stages.finders.timeout_s", findersObj.timeout_s, 30, 3600, 600),
      idle_timeout_s: parseBoundedInt(file, "stages.finders.idle_timeout_s", findersObj.idle_timeout_s, 30, 3600, 90),
      max_output_tokens: parseBoundedInt(file, "stages.finders.max_output_tokens", findersObj.max_output_tokens, 1, 131072, 49152),
      concurrency: parseBoundedInt(file, "stages.finders.concurrency", findersObj.concurrency, 1, 16, 8),
      provider_concurrency: parseIntMap(file, "stages.finders.provider_concurrency", findersObj.provider_concurrency, 1, 32),
      timeout_overrides: parseIntMap(file, "stages.finders.timeout_overrides", findersObj.timeout_overrides, 30, 3600),
      large_packet_threshold: parseBoundedInt(file, "stages.finders.large_packet_threshold", findersObj.large_packet_threshold, 1, 10_000, 8),
      frontier_packet_cap: parseBoundedInt(file, "stages.finders.frontier_packet_cap", findersObj.frontier_packet_cap, 1, 64, 4),
      deepseek_token_budget: parseBoundedInt(file, "stages.finders.deepseek_token_budget", findersObj.deepseek_token_budget, 1000, 200_000, 25_000),
      relmap_fraction: parseBoundedNumber(file, "stages.finders.relmap_fraction", findersObj.relmap_fraction, 0.05, 1, 0.3),
      prepare_timeout_min: parseBoundedInt(file, "stages.finders.prepare_timeout_min", findersObj.prepare_timeout_min, 1, 1440, 120),
      cost_ceiling_usd: parseBoundedNumber(file, "stages.finders.cost_ceiling_usd", findersObj.cost_ceiling_usd, 1, 10_000, 25),
      non_service_dirs: parseStringList(file, "stages.finders.non_service_dirs", findersObj.non_service_dirs),
    },
    merge: parseNamedStage(file, "merge", o.merge),
    verify: {
      ...parseNamedStage(file, "verify", verifyRaw),
      concurrency: parseBoundedInt(file, "stages.verify.concurrency", verifyRaw.concurrency, 1, 16, 4),
      timeout_s: parseBoundedInt(file, "stages.verify.timeout_s", verifyRaw.timeout_s, 30, 3600, 300),
      retries: parseBoundedInt(file, "stages.verify.retries", verifyRaw.retries, 0, 3, 1),
      low_nit_min_models: parseBoundedInt(file, "stages.verify.low_nit_min_models", verifyRaw.low_nit_min_models, 1, 8, 2),
      memory_line_window: parseBoundedInt(file, "stages.verify.memory_line_window", verifyRaw.memory_line_window, 0, 50, 5),
      memory_title_jaccard: parseProbability(file, "stages.verify.memory_title_jaccard", verifyRaw.memory_title_jaccard, 0.4),
    },
    orchestrate: parseNamedStage(file, "orchestrate", o.orchestrate),
  };
}



export function runDir(cfg: Pick<GlobalConfig, "work_dir">, jobId: string): string {
  return join(cfg.work_dir, "runs", jobId);
}

export function mirrorDir(cfg: Pick<GlobalConfig, "work_dir">, repo: string): string {
  return join(cfg.work_dir, "mirrors", `${repo}.git`);
}

export function sessionDir(cfg: Pick<GlobalConfig, "work_dir">, jobId: string): string {
  return join(cfg.work_dir, "sessions", jobId);
}

/** Compact per-job eval summary; lives outside run scratch so it survives retention. */
export function evalSummaryPath(cfg: Pick<GlobalConfig, "work_dir">, jobId: string): string {
  return join(cfg.work_dir, "evals", `${jobId}.json`);
}


/**
 * `<repo-name>-<pr>-<head sha>`; the name is lowercased with every run of characters outside [a-z0-9] turned into `-`. Full SHA: prefixes collide.
 * An explicit re-review of a completed head is run 2, 3, …, suffixed `-r<n>` so every run keeps its own record and run directory.
 */
export function jobId(repo: string, pr: number, headSha: string, runNumber = 1): string {
  const base = `${repoSlug(repo)}-${pr}-${headSha}`;
  return runNumber > 1 ? `${base}-r${runNumber}` : base;
}

/** Pre-PR identity (repository, head, base) as `<repo-name>-pre-<sha256 hex 32>`. */
export function prePrJobId(repo: string, headSha: string, baseSha: string): string {
  return `${repoSlug(repo)}-pre-${sha256Hex(`${repo}\0${headSha}\0${baseSha}`).slice(0, 32)}`;
}

function repoSlug(repo: string): string {
  const name = repo.split("/")[1]!.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return name || "repo";
}

/** File stem for a manifest lane id: "correctness#2" -> "correctness--2". */
export function laneFile(id: string): string {
  return id.replace("#", "--");
}
