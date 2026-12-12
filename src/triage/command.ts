import { resolve, join } from "node:path";
import { Database } from "bun:sqlite";
import { GitHubClient } from "../github/client.ts";
import { loadGlobalConfig, loadRepos } from "../lib/config.ts";
import type { Manifest, Review } from "../lib/types.ts";
import { ensureMirror, fetchJobRefs, mergeBaseSha, runGit } from "../prepare/mirror.ts";
import { runTriage } from "./index.ts";
import { countReviewedCommits } from "./reviewed-commits.ts";

const USAGE = "usage: triage --repo owner/repo --pr n [--force-full]\n       triage replay --run directory [--force-full]";

function flags(args: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--force-full") { out.set("force-full", "true"); continue; }
    const match = /^--(repo|pr|run)(?:=(.*))?$/.exec(arg);
    if (!match) throw new Error(`unexpected argument: ${arg}`);
    const value = match[2] ?? args[++i];
    if (!value || value.startsWith("--")) throw new Error(`missing value for --${match[1]}`);
    if (out.has(match[1]!)) throw new Error(`duplicate --${match[1]}`);
    out.set(match[1]!, value);
  }
  return out;
}

async function optionalJson(path: string): Promise<unknown | null> {
  const file = Bun.file(path);
  return await file.exists() ? file.json() : null;
}

/** Retention means at least one originating lane survives; no historical finder or verifier is rerun. */
export async function replayRetention(runDir: string, selected: readonly { lane: string }[]) {
  const review = await optionalJson(join(runDir, "review.json")) as Review | null;
  const consolidated = await optionalJson(join(runDir, "consolidated.json")) as {
    candidates: { id: string; lane: string; severity: string; title: string; file: string }[];
    groups?: { id: string; members: string[] }[];
  } | null;
  const verdicts = await optionalJson(join(runDir, "verify/verdicts.json")) as {
    finding_id: string; verdict: string;
  }[] | null;
  const lanes = new Set(selected.map(s => s.lane));
  const retained = (origins: string[]) => origins.some(l => lanes.has(l.replace(/#\d+$/, "")));
  const merged = await optionalJson(join(runDir, "merged.json")) as { groups: { id: string; members: string[] }[] } | null;
  const decision = await optionalJson(join(runDir, "decision.json")) as { keep: { item: string; title: string }[] } | null;
  const covered = new Set<string>();
  const findings = (review?.findings ?? []).filter(f => f.verifier === "confirmed").map(f => {
    const kept = decision?.keep.find(k => k.title === f.title);
    const members = merged?.groups.find(g => g.id === kept?.item)?.members
      ?? consolidated?.groups?.find(g => g.id === kept?.item)?.members ?? [];
    for (const member of members) covered.add(member);
    for (const c of consolidated?.candidates ?? []) if (c.file === f.file && c.title === f.title) covered.add(c.id);
    return { priority: f.priority as string, title: f.title, file: f.file, lanes: f.lanes, retained: retained(f.lanes) };
  });
  const upheld = new Set((verdicts ?? []).filter(v => v.verdict === "upheld").map(v => v.finding_id));
  const candidates = consolidated?.candidates ?? [];
  for (const candidate of candidates) {
    if (!upheld.has(candidate.id) || covered.has(candidate.id)) continue;
    const group = merged?.groups.find(g => g.members.includes(candidate.id))
      ?? consolidated?.groups?.find(g => g.members.includes(candidate.id));
    const members = candidates.filter(c => group ? group.members.includes(c.id) : c.id === candidate.id);
    for (const member of members) covered.add(member.id);
    const origins = [...new Set(members.map(c => c.lane))];
    const priorities: Record<string, string> = { CRITICAL: "P0", HIGH: "P1", MEDIUM: "P2", LOW: "P3", NIT: "P3" };
    const priority = members.filter(c => upheld.has(c.id)).map(c => priorities[c.severity] ?? "unknown").sort()[0] ?? "unknown";
    findings.push({ priority, title: candidate.title, file: candidate.file, lanes: origins, retained: retained(origins) });
  }
  return {
    artifacts: { review: review !== null, finder_candidates: consolidated !== null, verify: verdicts !== null },
    verified_findings: findings,
    retention_by_priority: ["P0", "P1", "P2", "P3"].map(priority => {
      const rows = findings.filter(f => f.priority === priority);
      const kept = rows.filter(f => f.retained).length;
      return { priority, total: rows.length, retained: kept, missed: rows.length - kept, retention: rows.length ? kept / rows.length : null };
    }),
  };
}

export async function triageCommand(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) { console.log(USAGE); return 0; }
  try {
    const replay = args[0] === "replay";
    const opts = flags(replay ? args.slice(1) : args);
    if (replay ? !opts.has("run") || opts.has("repo") || opts.has("pr") : !opts.has("repo") || !opts.has("pr") || opts.has("run")) throw new Error(USAGE);
    const cfg = await loadGlobalConfig();
    const repos = await loadRepos(cfg.root);
    let diff: string, repo: string, baseBranch: string, title: string;
    let runDir: string | undefined;
    let alreadyReviewedCommits: string | undefined;
    if (replay) {
      runDir = resolve(opts.get("run")!);
      const [patch, manifest, pr] = await Promise.all([
        Bun.file(join(runDir, "diff.patch")).text(),
        Bun.file(join(runDir, "manifest.json")).json() as Promise<Manifest>,
        Bun.file(join(runDir, "pr.md")).text(),
      ]);
      if (typeof manifest.repo !== "string" || typeof manifest.base_ref !== "string") throw new Error("manifest requires repo and base_ref");
      diff = patch; repo = manifest.repo; baseBranch = manifest.base_ref;
      title = /^## Title\r?\n<untrusted-pr-data>\r?\n([\s\S]*?)\r?\n<\/untrusted-pr-data>/m.exec(pr)?.[1]
        ?? /^#\s+(.+)$/m.exec(pr)?.[1] ?? "";
    } else {
      repo = opts.get("repo")!;
      const number = Number(opts.get("pr"));
      if (!/^[^/\s]+\/[^/\s]+$/.test(repo) || !Number.isSafeInteger(number) || number < 1) throw new Error("--repo must be owner/repo and --pr a positive integer");
      const repoCfg = repos.get(repo);
      if (!repoCfg) throw new Error(`unconfigured repository: ${repo}`);
      const gh = new GitHubClient({ cfg });
      const pr = await gh.getPull(repo, number);
      const auth = { token: await gh.auth.installationToken(repo) };
      const mirror = await ensureMirror({ work_dir: resolve("work/triage") }, repoCfg, auth);
      await fetchJobRefs(mirror, pr, auth);
      const base = await mergeBaseSha(mirror, pr.base_ref, pr.head_sha);
      diff = (await runGit(["diff", "--no-ext-diff", "--no-textconv", "--find-renames", `${base}...${pr.head_sha}`, "--"], { cwd: mirror })).stdout;
      baseBranch = pr.base_ref; title = pr.title;
      if (baseBranch === "master") {
        try {
          const db = new Database(resolve("../open-review-bot/state.db"), { readonly: true });
          let heads: string[];
          try {
            heads = (db.query("SELECT DISTINCT head_sha FROM jobs WHERE repo = ? AND state = 'completed' AND kind = 'pull_request'").all(repo) as { head_sha: string }[]).map(row => row.head_sha);
          } finally { db.close(); }
          if (heads.length > 0) {
            const commits: string[] = [];
            for (let page = 1; ; page++) {
              const response = await fetch(`${gh.auth.apiBase}/repos/${repo}/pulls/${number}/commits?per_page=100&page=${page}`, {
                headers: { Authorization: `Bearer ${auth.token}`, Accept: "application/vnd.github+json" },
              });
              if (!response.ok) throw new Error("PR commits unavailable");
              const rows = await response.json() as { sha: string }[];
              commits.push(...rows.map(row => row.sha));
              if (rows.length < 100) break;
            }
            alreadyReviewedCommits = await countReviewedCommits(commits, heads, mirror);
          }
        } catch { /* Best-effort metadata must not block triage. */ }
      }
    }
    const repoCfg = repos.get(repo);
    if (!repoCfg) throw new Error(`unconfigured repository: ${repo}`);
    const result = await runTriage({ diff, repo: repoCfg, cfg, baseBranch, title, forceFull: opts.has("force-full"), alreadyReviewedCommits });
    const retention = runDir ? await replayRetention(runDir, result.selected) : undefined;
    console.log(JSON.stringify({ ...result, ...(retention ? { replay: retention } : {}) }, null, 2));
    console.error(`shape=${result.shape} lanes+p=${result.selected.map(s => `${s.lane}:${s.p ?? "n/a"}`).join(",")} skipped=${result.skipped.map(s => `${s.lane}:${s.p ?? "n/a"} (${s.reason})`).join(",")} guardrails=${result.guardrails.join("; ")} cost_usd=${result.cost_usd.toFixed(6)}`);
    if (retention) for (const row of retention.retention_by_priority) console.error(`${row.priority}: retained=${row.retained}/${row.total} missed=${row.missed}`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) process.exitCode = await triageCommand(process.argv.slice(2));
