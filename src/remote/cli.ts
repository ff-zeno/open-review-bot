// Remote review commands. They talk only to the HTTP API named in the client config file (see config.ts) with its token as
// the bearer credential, and never open the server configuration or SQLite. submit may read the current directory's git
// checkout to default the repository and branch. One request per call (two when resolving a branch): no waiting for
// completion and no automatic retries.

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { runGit } from "../prepare/mirror.ts";
import { buildTriageModel, formatResultHuman, reportMetaFromStatus, type ReportAnnotation } from "../report/model.ts";
import { renderTriageHtml } from "../report/html.ts";
import type { Review } from "../lib/types.ts";
import { loadClientConfig, type ClientConfig } from "./config.ts";

export const REMOTE_COMMANDS = ["check", "dashboard", "reviews", "submit", "review-status", "review-result", "triage"] as const;
export type RemoteCommand = (typeof REMOTE_COMMANDS)[number];

export const REMOTE_USAGE = `remote review commands (settings in open-review-bot.local.json, written by install.sh):
  check [--json]
                                 report checkout, settings, server, token, submit repos, dashboard, and this repository
  dashboard [--json]
                                 print the dashboard URL
  reviews [--repository <owner/name>] [--state <state>] [--limit N] [--json]
                                 list recent reviews, newest first
  submit --base-ref <branch> [--repository <owner/name>] [--head-ref <branch> | --head <sha> --base <sha>] [--title <text>] [--force] [--dry-run] [--yes] [--json]
                                 request a review of pushed commits; --dry-run resolves and prints without starting one;
                                 without --repository / --head-ref, uses the current checkout's origin remote and branch;
                                 --yes skips confirmation; --force starts a new review even if this head was reviewed;
                                 default title: head ref plus head commit subject
  review-status <job_id> [--json]
  review-result <job_id> [--json]   priority summary and report URL; exits nonzero unless completed
  triage <job_id> [--out <file>] [--html <file>] [--json]
                                 output structured triage JSON for a completed review (or write to --out / standalone HTML to --html); exits nonzero unless completed`;

export interface RemoteIO {
  /** Path of the client config file (see config.ts). */
  configPath: string;
  /** Directory whose git checkout supplies submit's default repository and branch. */
  cwd: string;
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  out: (line: string) => void;
  err: (line: string) => void;
  /** True when stdin and stderr are TTYs. Tests inject this. */
  interactive: boolean;
  /** One stdin line for the submit prompt. Tests inject this. */
  readLine: () => Promise<string>;
}

const TIMEOUT_MS = 30_000;
const CHECKOUT = resolve(import.meta.dir, "..", "..");
const GITHUB_REPO = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/;
type Reply = { ok: true; status: number; body: Record<string, unknown> } | { ok: false; error: string; status?: number; body?: unknown };
type MeRepo = { repository: string; can_submit: boolean; base_refs: string[] };
type Me = { identity: string; repositories: MeRepo[]; dashboard_url: string };

const VALUE_FLAGS: Record<RemoteCommand, readonly string[]> = {
  check: [],
  dashboard: [],
  reviews: ["repository", "state", "limit"],
  submit: ["repository", "head", "base", "base-ref", "head-ref", "title"],
  "review-status": [],
  "review-result": [],
  triage: ["out", "html"],
};

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** Parse `--flag value` pairs plus boolean `--json` / `--yes` / `--dry-run`; null on unknown or repeated value flags. */
function flags(
  args: string[],
  allowed: readonly string[],
  allow: { yes?: boolean; dryRun?: boolean; force?: boolean },
): { values: Map<string, string>; positional: string[]; json: boolean; yes: boolean; dryRun: boolean; force: boolean } | null {
  const values = new Map<string, string>();
  const positional: string[] = [];
  let json = false;
  let yes = false;
  let dryRun = false;
  let force = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") { json = true; continue; }
    if (a === "--force") {
      if (!allow.force || force) return null;
      force = true;
      continue;
    }
    if (a === "--yes") {
      if (!allow.yes) return null;
      yes = true;
      continue;
    }
    if (a === "--dry-run") {
      if (!allow.dryRun) return null;
      dryRun = true;
      continue;
    }
    if (a.startsWith("--")) {
      const name = a.slice(2);
      const v = args[i + 1];
      if (!allowed.includes(name) || values.has(name) || v === undefined) return null;
      values.set(name, v);
      i++;
      continue;
    }
    positional.push(a);
  }
  return { values, positional, json, yes, dryRun, force };
}

function parseMe(body: Record<string, unknown>): Me | null {
  if (typeof body.identity !== "string" || !body.identity) return null;
  if (typeof body.dashboard_url !== "string" || !body.dashboard_url) return null;
  if (!Array.isArray(body.repositories)) return null;
  const repositories: MeRepo[] = [];
  for (const row of body.repositories) {
    if (!row || typeof row !== "object") return null;
    const r = row as Record<string, unknown>;
    if (typeof r.repository !== "string" || typeof r.can_submit !== "boolean" || !Array.isArray(r.base_refs)) return null;
    if (r.base_refs.some(b => typeof b !== "string")) return null;
    repositories.push({ repository: r.repository, can_submit: r.can_submit, base_refs: r.base_refs as string[] });
  }
  return { identity: body.identity, repositories, dashboard_url: body.dashboard_url };
}

function age(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function reviewLine(s: Record<string, unknown>): string {
  const state = String(s.state ?? "");
  const stage = typeof s.stage === "string" && s.stage ? `+${s.stage}` : "";
  const pr = s.pull_request;
  const kind = typeof pr === "number" ? `PR#${pr}` : String(s.kind ?? "");
  const by = typeof s.requested_by === "string" && s.requested_by ? s.requested_by : "—";
  const when = typeof s.created_at === "string" ? age(s.created_at) : "";
  const title = typeof s.title === "string" && s.title ? s.title : "";
  return [s.job_id, `${state}${stage}`, s.repository, kind, by, when, title].filter(x => x !== "").join(" · ");
}

export async function runRemote(cmd: RemoteCommand, args: string[], io: RemoteIO): Promise<number> {
  const parsed = flags(args, VALUE_FLAGS[cmd], cmd === "submit" ? { yes: true, dryRun: true, force: true } : {});
  const asJson = parsed?.json ?? args.includes("--json");
  const fail = (code: number, error: string, extra: Record<string, unknown> = {}): number => {
    if (asJson) io.out(JSON.stringify({ error, ...extra }));
    else io.err(`open-review-bot ${cmd}: ${error}${extra.reason ? ` (${String(extra.reason)})` : ""}${extra.detail ? `: ${String(extra.detail)}` : ""}${extra.status ? ` [HTTP ${String(extra.status)}]` : ""}`);
    return code;
  };
  if (!parsed) return fail(2, "usage", { usage: REMOTE_USAGE });

  const config = await loadClientConfig(io.configPath);
  if (cmd === "check") return runCheck(parsed, asJson, io, config, fail);

  if ("error" in config) return fail(2, config.error);
  let endpoint: URL;
  try { endpoint = new URL(config.url); } catch { return fail(2, `url in ${io.configPath} is not a URL`); }
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && isLoopback(endpoint.hostname))) {
    return fail(2, "url must be https:// (plain http only for loopback)");
  }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return fail(2, "url must be a bare origin or path");
  const token = config.token;
  const root = endpoint.href.replace(/\/+$/, "");

  const call = async (method: string, path: string, body?: unknown): Promise<Reply> => {
    try {
      const res = await io.fetch(root + path, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "error",
      });
      const parsedBody = await res.json().catch(() => null);
      if (!res.ok) {
        const b = parsedBody && typeof parsedBody === "object" ? parsedBody as Record<string, unknown> : {};
        const error = res.status === 401 ? "unauthenticated" : res.status === 404 ? "not found or not permitted" : typeof b.error === "string" ? b.error : `http ${res.status}`;
        return { ok: false, error, status: res.status, body: parsedBody };
      }
      if (!parsedBody || typeof parsedBody !== "object") return { ok: false, error: "malformed response", status: res.status };
      return { ok: true, status: res.status, body: parsedBody as Record<string, unknown> };
    } catch {
      return { ok: false, error: "endpoint unreachable" };
    }
  };
  const failed = (r: Extract<Reply, { ok: false }>) => {
    const b = r.body && typeof r.body === "object" ? r.body as Record<string, unknown> : {};
    return fail(1, r.error, { ...(r.status ? { status: r.status } : {}), ...(typeof b.reason === "string" ? { reason: b.reason } : {}), ...(typeof b.detail === "string" ? { detail: b.detail } : {}) });
  };

  if (cmd === "dashboard") {
    if (parsed.positional.length) return fail(2, "usage", { usage: REMOTE_USAGE });
    const r = await call("GET", "/v1/me");
    if (!r.ok) return failed(r);
    const me = parseMe(r.body);
    if (!me) return fail(1, "malformed response");
    if (asJson) io.out(JSON.stringify({ dashboard_url: me.dashboard_url }));
    else {
      io.out(me.dashboard_url);
      io.out("Sign in with the same token stored by install.sh.");
    }
    return 0;
  }

  if (cmd === "reviews") {
    if (parsed.positional.length) return fail(2, "usage", { usage: REMOTE_USAGE });
    const q = new URLSearchParams();
    const repository = parsed.values.get("repository");
    const state = parsed.values.get("state");
    const limit = parsed.values.get("limit");
    if (repository !== undefined) q.set("repository", repository);
    if (state !== undefined) q.set("state", state);
    if (limit !== undefined) q.set("limit", limit);
    const r = await call("GET", `/v1/reviews${q.size ? `?${q}` : ""}`);
    if (!r.ok) return failed(r);
    const reviews = r.body.reviews;
    if (!Array.isArray(reviews)) return fail(1, "malformed response");
    if (asJson) io.out(JSON.stringify(r.body));
    else for (const row of reviews) {
      if (row && typeof row === "object") io.out(reviewLine(row as Record<string, unknown>));
    }
    return 0;
  }

  if (cmd === "submit") {
    const v = parsed.values;
    const baseRef = v.get("base-ref");
    let repository = v.get("repository"), headRef = v.get("head-ref");
    let head = v.get("head"), baseSha = v.get("base");
    const explicit = head !== undefined || baseSha !== undefined;
    if (parsed.positional.length || !baseRef || (explicit && (head === undefined || baseSha === undefined || headRef !== undefined))) {
      return fail(2, "usage", { usage: REMOTE_USAGE });
    }
    const git = async (...gitArgs: string[]): Promise<string> => {
      const r = await runGit(gitArgs, { cwd: io.cwd, allowFail: true });
      return r.code === 0 ? r.stdout.trim() : "";
    };
    if (!repository) {
      repository = GITHUB_REPO.exec(await git("remote", "get-url", "origin"))?.[1];
      if (!repository) return fail(2, "no --repository given and the current directory has no GitHub origin remote");
    }
    let localHead = "";
    if (!explicit && headRef === undefined) {
      headRef = await git("symbolic-ref", "--quiet", "--short", "HEAD");
      if (!headRef) return fail(2, "no --head-ref given and the current directory is not on a branch");
      localHead = await git("rev-parse", "HEAD");
    }
    let headSubject: string | undefined;
    if (!explicit) {
      const q = new URLSearchParams({ repository, head_ref: headRef!, base_ref: baseRef });
      const refs = await call("GET", `/v1/refs?${q}`);
      if (!refs.ok) return failed(refs);
      head = String(refs.body.head_sha);
      baseSha = String(refs.body.base_sha);
      headSubject = typeof refs.body.head_subject === "string" ? refs.body.head_subject : undefined;
      if (localHead && localHead !== head) {
        io.err(`warning: local ${headRef} is at ${localHead.slice(0, 12)} but GitHub has ${head.slice(0, 12)}; the review uses GitHub's commit`);
      }
    }
    if (!headSubject && head) {
      try { headSubject = (await runGit(["show", "-s", "--format=%s", head], { cwd: io.cwd })).stdout.trim(); } catch { /* No local commit for an explicit remote SHA. */ }
    }
    const rawTitle = `${headRef ?? head}${headSubject ? `: ${headSubject}` : ""}`;
    const title = v.get("title") ?? [...rawTitle].slice(0, 256).join("");
    if (parsed.dryRun) {
      const body = { dry_run: true, repository, head_sha: head, base_sha: baseSha, base_ref: baseRef, title, ...(parsed.force ? { force: true } : {}) };
      if (asJson) io.out(JSON.stringify(body));
      else io.out(`would review ${repository} ${head!.slice(0, 12)} ${baseRef}@${baseSha!.slice(0, 12)}${title ? ` ${title}` : ""}`);
      return 0;
    }
    if (!parsed.yes) {
      if (!io.interactive) return fail(2, "confirmation required", { detail: "rerun with --yes after you confirm" });
      io.err(`${repository} ${head!.slice(0, 12)} ${baseRef}@${baseSha!.slice(0, 12)}${title ? ` ${title}` : ""}`);
      io.err("Start review? [y/N]");
      const answer = (await io.readLine()).trim().toLowerCase();
      if (answer !== "y" && answer !== "yes") {
        io.err("cancelled");
        return 1;
      }
    }
    const r = await call("POST", "/v1/reviews", { repository, head_sha: head, base_sha: baseSha, base_ref: baseRef, title, ...(parsed.force ? { force: true } : {}) });
    if (!r.ok) return failed(r);
    const state = String(r.body.state);
    if (asJson) io.out(JSON.stringify({ ...r.body, repository, head_sha: head, base_sha: baseSha, base_ref: baseRef }));
    else io.out(`${r.body.created ? "queued" : "existing"} ${String(r.body.job_id)} · ${state} · ${repository} ${head!.slice(0, 12)} on ${baseRef}@${baseSha!.slice(0, 12)}`);
    return state === "failed" || state === "unavailable" ? 1 : 0;
  }

  const [id, ...extra] = parsed.positional;
  if (!id || extra.length) return fail(2, "usage", { usage: REMOTE_USAGE });
  const r = await call("GET", `/v1/reviews/${encodeURIComponent(id)}`);
  if (!r.ok) return failed(r);
  const s = r.body;
  const state = String(s.state);
  if (cmd === "review-status") {
    if (asJson) io.out(JSON.stringify(s));
    else io.out(`${String(s.job_id)} · ${state}${s.stage ? ` · ${String(s.stage)}` : ""}${s.reason ? ` · ${String(s.reason)}` : ""} · ${String(s.repository)} ${String(s.kind)}${typeof s.requested_by === "string" && s.requested_by ? ` by ${s.requested_by}` : ""} head ${String(s.head_sha)} base ${String(s.base_sha)}${s.merge_base_sha ? ` merge-base ${String(s.merge_base_sha)}` : ""}`);
    return state === "failed" || state === "unavailable" ? 1 : 0;
  }
  const result = s.result as { summary_markdown?: unknown; review?: unknown; completed_at?: unknown; report?: ReportAnnotation } | null | undefined;
  if (state !== "completed" || !result || typeof result !== "object") {
    return fail(1, state === "completed" ? "result unavailable" : `no result: job is ${state}`, { job_id: s.job_id, state, ...(s.reason ? { reason: s.reason } : {}) });
  }
  if (cmd === "review-result") {
    if (asJson) io.out(JSON.stringify(s));
    else if (result.report && typeof result.report.url === "string") io.out(formatResultHuman(result.report));
    else io.out(String(result.summary_markdown ?? ""));
    return 0;
  }
  const review = result.review;
  if (!review || typeof review !== "object") {
    return fail(1, "result unavailable", { job_id: s.job_id, state });
  }
  const outArg = parsed.values.get("out");
  const htmlArg = parsed.values.get("html");
  const reportUrl = result.report && typeof result.report.url === "string" ? result.report.url : "";
  let origin = "";
  try { if (reportUrl) origin = new URL(reportUrl).origin; } catch { /* leave empty */ }
  const meta = reportMetaFromStatus({
    job_id: String(s.job_id),
    repository: String(s.repository ?? ""),
    kind: s.kind === "pull_request" ? "pull_request" : "pre_pr",
    pull_request: typeof s.pull_request === "number" ? s.pull_request : null,
    title: typeof s.title === "string" ? s.title : null,
    head_sha: String(s.head_sha ?? ""),
    base_sha: typeof s.base_sha === "string" ? s.base_sha : null,
    requested_by: typeof s.requested_by === "string" ? s.requested_by : null,
    result: { completed_at: typeof result.completed_at === "string" ? result.completed_at : "", report: reportUrl ? { url: reportUrl } : undefined },
  }, origin || "https://invalid.local");
  const triageModel = buildTriageModel(review as Review, {
    ...meta,
    report_url: reportUrl || null,
  });
  const outPath = outArg !== undefined ? resolve(io.cwd, outArg) : null;
  const htmlPath = htmlArg !== undefined ? resolve(io.cwd, htmlArg) : null;
  if (outPath !== null) {
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(triageModel, null, 2)}\n`);
  }
  if (htmlPath !== null) {
    await mkdir(dirname(htmlPath), { recursive: true });
    await writeFile(htmlPath, renderTriageHtml(review as Review, meta, htmlPath));
  }
  if (outPath !== null || htmlPath !== null) {
    if (asJson) {
      io.out(JSON.stringify({
        job_id: s.job_id,
        ...(outPath !== null ? { path: outPath } : {}),
        ...(htmlPath !== null ? { html_path: htmlPath } : {}),
        report: result.report ?? null,
      }));
    } else {
      if (outPath !== null) io.out(outPath);
      if (htmlPath !== null) io.out(htmlPath);
    }
    return 0;
  }
  io.out(JSON.stringify(triageModel));
  return 0;
}

async function runCheck(
  parsed: { positional: string[] },
  asJson: boolean,
  io: RemoteIO,
  config: ClientConfig | { error: string },
  fail: (code: number, error: string, extra?: Record<string, unknown>) => number,
): Promise<number> {
  if (parsed.positional.length) return fail(2, "usage", { usage: REMOTE_USAGE });
  const json: Record<string, unknown> = { checkout: CHECKOUT, settings: io.configPath };
  const ok = (text: string) => { if (!asJson) io.out(`ok  ${text}`); };
  const stop = (code: number, error: string, extra: Record<string, unknown> = {}) => {
    if (asJson) io.out(JSON.stringify({ error, ...json, ...extra }));
    else io.err(`fail  ${error}`);
    return code;
  };

  ok(`checkout ${CHECKOUT}`);
  if ("error" in config) return stop(2, config.error);
  ok(`settings ${io.configPath}`);

  let endpoint: URL;
  try { endpoint = new URL(config.url); } catch { return stop(2, `url in ${io.configPath} is not a URL; rerun ./install.sh --reset`); }
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && isLoopback(endpoint.hostname))) {
    return stop(2, "url must be https:// (plain http only for loopback); rerun ./install.sh --reset");
  }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    return stop(2, "url must be a bare origin or path; rerun ./install.sh --reset");
  }
  const root = endpoint.href.replace(/\/+$/, "");
  json.url = root;
  ok(`server ${root}`);

  let reply: Reply;
  try {
    const res = await io.fetch(root + "/v1/me", {
      method: "GET",
      headers: { authorization: `Bearer ${config.token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "error",
    });
    const parsedBody = await res.json().catch(() => null);
    if (!res.ok) {
      const b = parsedBody && typeof parsedBody === "object" ? parsedBody as Record<string, unknown> : {};
      const error = res.status === 401 ? "unauthenticated" : res.status === 404 ? "not found or not permitted" : typeof b.error === "string" ? b.error : `http ${res.status}`;
      reply = { ok: false, error, status: res.status, body: parsedBody };
    } else if (!parsedBody || typeof parsedBody !== "object") {
      reply = { ok: false, error: "malformed response", status: res.status };
    } else {
      reply = { ok: true, status: res.status, body: parsedBody as Record<string, unknown> };
    }
  } catch {
    reply = { ok: false, error: "endpoint unreachable" };
  }
  if (!reply.ok && reply.error === "endpoint unreachable") {
    return stop(1, `cannot reach ${root}; check that the server is running and your network or VPN can reach it`);
  }
  ok("reachable");
  if (!reply.ok) {
    if (reply.error === "unauthenticated" || reply.status === 401) {
      return stop(1, "token rejected; rerun ./install.sh --reset", { status: reply.status });
    }
    // /v1/me answers every accepted token, so 404 means the server predates this command.
    if (reply.status === 404) return stop(1, "server does not support check yet; ask the server admin to update and restart open-review-bot", { status: 404 });
    return stop(1, reply.error, { ...(reply.status ? { status: reply.status } : {}) });
  }
  const me = parseMe(reply.body);
  if (!me) return stop(1, "server returned a malformed /v1/me response");
  json.identity = me.identity;
  json.repositories = me.repositories;
  json.dashboard_url = me.dashboard_url;
  ok(`identity ${me.identity}`);
  const submittable = me.repositories.filter(r => r.can_submit);
  ok(submittable.length
    ? `submit ${submittable.map(r => r.base_refs.length ? `${r.repository} (${r.base_refs.join(", ")})` : r.repository).join("; ")}`
    : "submit none");
  ok(`dashboard ${me.dashboard_url}`);

  json.current_repository = null;
  if (resolve(io.cwd) !== CHECKOUT) {
    const originGit = await runGit(["remote", "get-url", "origin"], { cwd: io.cwd, allowFail: true });
    const origin = originGit.code === 0 ? originGit.stdout.trim() : "";
    const repository = origin ? GITHUB_REPO.exec(origin)?.[1] : undefined;
    if (repository) {
      const row = me.repositories.find(r => r.repository === repository);
      json.current_repository = { repository, covered: !!row, can_submit: row?.can_submit === true };
      if (!row) return stop(1, `this repository ${repository} is not covered by your token; ask the operator to grant access`);
      if (!row.can_submit) return stop(1, `this repository ${repository} is readable but not submittable; ask the operator to grant submit`);
      ok(`repository ${repository} can submit`);
    }
  }

  if (asJson) io.out(JSON.stringify(json));
  return 0;
}
