#!/usr/bin/env bun
// open-review-bot worker CLI. Supply API keys and GitHub App credentials via environment variables (.env, systemd, or secret manager).

import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { dashboardJobs, renderText } from "./dashboard/index.ts";
import { isAbsolute, join, resolve } from "node:path";
import { GitHubClient } from "./github/client.ts";
import { pollOnce, runPoller } from "./intake/poller.ts";
import { runJanitor } from "./janitor/index.ts";
import { loadGlobalConfig, loadRepos, runDir } from "./lib/config.ts";
import { decisionsKey } from "./route/clients.ts";
import { compressCommand } from "./compress/command.ts";
import { consolidateCommand } from "./consolidate/command.ts";
import { relmapCommand } from "./context/command.ts";
import { routeCommand } from "./route/command.ts";
import { staticCommand } from "./static/command.ts";
import { findersCommand } from "./finders/command.ts";
import { orchestrateCommand } from "./orchestrate/command.ts";
import { verifyCommand } from "./verify/command.ts";
import { triageCommand } from "./triage/command.ts";
import type { GlobalConfig, JobState, RepoConfig } from "./lib/types.ts";
import { renderShadow, writePostPlan, buildPostPlan } from "./post/render.ts";
import { loadPlanSources, planLiveCalls } from "./post/live.ts";
import { validateRun } from "./post/validate.ts";
import { recordWontfix } from "./memory/index.ts";
import { QueueStore } from "./queue/store.ts";
import { Worker } from "./worker.ts";
import { REVIEW_STATES } from "./api/types.ts";
import { createReviewService } from "./api/service.ts";
import { startHttpServer } from "./http/server.ts";
import { REMOTE_COMMANDS, REMOTE_USAGE, runRemote, type RemoteCommand } from "./remote/cli.ts";
import { clientConfigPath } from "./remote/config.ts";

const USAGE = `usage: open-review-bot <command>
  daemon [--no-poll]             poll, prepare, review; shadow renders locally, live posts as the App;
                                 serves the authenticated HTTP API and dashboard when http: is configured;
                                 --no-poll works only jobs already queued (e.g. via enqueue)
  poll                           one poll of every configured repo; enqueue eligible PRs
  enqueue <owner/repo> <pr>      enqueue one PR at its current head
  render <job-id|runDir> [--out <dir>]
                                 rewrite review.md; --out writes summary.md + inline comments
  post-dry <runDir>              print the GitHub calls live mode would make; does not post
                                 (">=N" bytes: completion comment, whose ids GitHub assigns at post time)
  janitor                         prune scratch, expired posted runs, and unused mirrors
  status                         job counts and active jobs
  finding wontfix <repo> <pr> <fingerprint> <reason>
                                 record a won't-fix so later reviews stay silent on that finding
  triage --repo owner/repo --pr n [--force-full]
                                 read-only PR triage; JSON plus lane probabilities and cost
  triage replay --run <dir>       replay triage and report verified-finding retention by priority

v2 cascade stages (no GitHub; route --decide, finders run, verify and orchestrate call models, all else offline):
  compress --diff <patch> --budget <n> [--per-file-cap <0-1>] [--head-tree <dir>] [--out <file>]
  relmap --tree <head dir> --diff <patch> [--max-bytes-per-file N] [--pack go|react-ts] --out <file>
  route (--files <json> | --diff <patch>) [--lanes a,b] [--rules <yml>] [--decide none|jev|openai|mercury] [--criticality on|off] [--out <file>]
  static --head <dir> --base <dir> --diff <patch> --rules <dir> [--deadcode-modules a,b] --out <file>
  consolidate --run <dir> --tree <dir> [--raw <dir>] [--static <file>] --out <file>
  finders packets|run ...        build finder packets / run one model over them (see finders --help)
  verify prepare|parse ...       build verifier batches / parse verifier output (see verify --help)
  orchestrate --consolidated <file> --tree <dir> --out <dir> [...]  merge worker + orchestrator -> review.json

${REMOTE_USAGE}`;

const DISPATCH_MS = 5_000;
const JANITOR_MS = 3_600_000;
const STATES: readonly JobState[] = REVIEW_STATES;

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

const STAGES: Record<string, (args: string[]) => Promise<number>> = {
  compress: compressCommand,
  relmap: relmapCommand,
  route: routeCommand,
  static: staticCommand,
  consolidate: consolidateCommand,
  finders: findersCommand,
  verify: verifyCommand,
  orchestrate: orchestrateCommand,
  triage: triageCommand,
};

export function missingOpenAIDecisionsKey(opts: {
  command: string;
  stages: { triage?: { enabled: boolean }; route: { model: string } };
  env?: Record<string, string | undefined>;
}): string | null {
  if (!["daemon", "poll", "enqueue"].includes(opts.command)) return null;
  const triageOn = opts.stages.triage?.enabled !== false;
  if (!triageOn && opts.stages.route.model !== "openai") return null;
  if (decisionsKey(opts.env ?? process.env)) return null;
  return "OpenAI Decisions requires OPENAI_API_KEY (or OPENAI_DECISIONS_API_KEY or FLUX_REVIEW_OPENAI_DECISIONS_API_KEY). To run without it, set stages.triage.enabled: false and stages.route.model: rules.";
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log(USAGE);
    return cmd ? 0 : 2;
  }
  // Remote commands run before any local configuration, repository or database is opened.
  // Pipeline `triage --repo` / `triage replay` stay local; `triage <job_id>` is the remote command.
  if ((REMOTE_COMMANDS as readonly string[]).includes(cmd) && !(cmd === "triage" && (args[0] === "replay" || args.includes("--repo")))) {
    return runRemote(cmd as RemoteCommand, args, {
      configPath: clientConfigPath(process.env),
      cwd: process.cwd(),
      fetch,
      out: line => console.log(line),
      err: line => console.error(line),
      interactive: process.stdin.isTTY === true && process.stderr.isTTY === true,
      readLine: () => {
        const { promise, resolve } = Promise.withResolvers<string>();
        const rl = createInterface({ input: process.stdin });
        // EOF (Ctrl-D) closes the interface without an answer; an empty answer cancels.
        // Pausing stdin afterwards lets the process exit once the command finishes.
        rl.on("close", () => {
          process.stdin.pause();
          resolve("");
        });
        rl.question("", line => {
          resolve(line);
          rl.close();
        });
        return promise;
      },
    });
  }
  // Stage commands need neither global config nor GitHub credentials.
  const stage = STAGES[cmd];
  if (stage) return stage(args);
  const cfg = await loadGlobalConfig();
  const repos = await loadRepos(cfg.root);

  switch (cmd) {
    case "render": {
      let outDir: string | undefined;
      const positional: string[] = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "--out") {
          const v = args[++i];
          if (!v || v.startsWith("--")) return usageError("render --out needs a directory");
          outDir = v;
          continue;
        }
        if (a.startsWith("--")) return usageError(`unknown flag: ${a}`);
        positional.push(a);
      }
      const target = positional[0];
      if (!target || positional.length > 1) return usageError("render needs a job id or run directory");
      const asPath = isAbsolute(target) ? target : resolve(target);
      const dir = existsSync(asPath) ? asPath : runDir(cfg, target);
      const result = await validateRun(dir);
      if (!result.ok) {
        console.error(`invalid review:\n  ${result.errors.join("\n  ")}`);
        return 1;
      }
      const plan = await renderShadow(dir);
      console.log(join(dir, "review.md"));
      if (outDir) {
        const absOut = isAbsolute(outDir) ? outDir : resolve(outDir);
        await writePostPlan(plan, absOut);
        console.log(join(absOut, "summary.md"));
      }
      return 0;
    }
    case "post-dry": {
      const target = args[0];
      if (!target || args.length !== 1) return usageError("post-dry needs a run directory");
      const asPath = isAbsolute(target) ? target : resolve(target);
      const dir = existsSync(asPath) ? asPath : runDir(cfg, target);
      const { review, manifest, hunks, triage } = await loadPlanSources(dir);
      if (manifest.pr === null) return usageError("post-dry needs a pull-request run; pre-PR reviews are never published");
      const plan = buildPostPlan(review, manifest, hunks, triage);
      for (const call of planLiveCalls(manifest.repo, manifest.pr, plan)) {
        console.log(`${call.method} ${call.path} ${call.exact ? "" : ">="}${call.bytes}`);
      }
      return 0;
    }
    case "status": {
      const queue = new QueueStore(cfg.state_db, cfg.concurrency);
      if (args.includes("--verbose")) {
        console.log(renderText(await dashboardJobs(queue, cfg.work_dir)));
        queue.close();
        return 0;
      }
      for (const s of STATES) {
        const jobs = queue.listByState(s);
        console.log(`${s.padEnd(10)} ${jobs.length}`);
        if (s === "preparing" || s === "reviewing" || s === "queued") for (const j of jobs) console.log(`  ${j.id}`);
      }
      queue.close();
      return 0;
    }
    case "janitor": {
      const queue = new QueueStore(cfg.state_db, cfg.concurrency);
      const report = await runJanitor(cfg, { queue, repos });
      queue.close();
      console.log(JSON.stringify(report, null, 2));
      return 0;
    }
    case "finding": {
      const [sub, repoArg, prArg, fp, ...reasonParts] = args;
      if (sub !== "wontfix") return usageError("finding needs: wontfix <repo> <pr> <fingerprint> <reason>");
      const pr = Number(prArg);
      const reason = reasonParts.join(" ").trim();
      if (!repoArg || !Number.isInteger(pr) || pr < 1 || !fp || !reason) {
        return usageError("finding wontfix needs <repo> <pr> <fingerprint> <reason>");
      }
      const queue = new QueueStore(cfg.state_db, cfg.concurrency);
      try {
        const rec = recordWontfix(queue.db, { repo: repoArg, pr, fingerprint: fp, reason });
        if (!rec.ok) {
          console.error(rec.error);
          return 1;
        }
        const loc = rec.line != null ? `${rec.file}:${rec.line}` : rec.file;
        console.log(`wontfix ${rec.fingerprint} ${repoArg}#${pr} ${loc}`);
        return 0;
      } finally {
        queue.close();
      }
    }
  }

  if (cfg.stages) {
    const keyErr = missingOpenAIDecisionsKey({ command: cmd, stages: cfg.stages, env: process.env });
    if (keyErr) {
      console.error(keyErr);
      return 1;
    }
  }

  // Commands below talk to GitHub through the App.
  const gh = new GitHubClient({ cfg });
  const queue = new QueueStore(cfg.state_db, cfg.concurrency);
  try {
    switch (cmd) {
      case "poll": {
        const startedAt = new Date();
        console.log(JSON.stringify(await pollOnce({ cfg, repos, gh, queue, now: () => new Date(), startedAt, log })));
        return 0;
      }
      case "enqueue": {
        const [repo, prArg] = args;
        const pr = Number(prArg);
        if (!repo || !Number.isInteger(pr) || pr < 1) return usageError("enqueue needs <owner/repo> <pr>");
        if (!repos.has(repo)) return usageError(`${repo} is not in config/repos.yml`);
        const info = await gh.getPull(repo, pr);
        const r = queue.enqueue({ repo, pr, head_sha: info.head_sha, base_sha: info.base_sha, base_ref: info.base_ref, head_ref: info.head_ref, title: info.title });
        console.log(`${r.job.id} ${r.inserted ? "enqueued" : `already ${r.job.state}`}`);
        return 0;
      }
      case "daemon":
        await daemon(cfg, repos, gh, queue, { poll: !args.includes("--no-poll") });
        return 0;
      default:
        return usageError(`unknown command: ${cmd}`);
    }
  } finally {
    queue.close();
  }
}

async function daemon(
  cfg: GlobalConfig,
  repos: Map<string, RepoConfig>,
  gh: GitHubClient,
  queue: QueueStore,
  opts: { poll: boolean },
): Promise<void> {
  const http = cfg.http
    ? startHttpServer({
        http: cfg.http,
        identities: cfg.identities ?? [],
        repos,
        service: createReviewService({ cfg, repos, queue, gitAuth: async repo => ({ token: await gh.auth.installationToken(repo) }), log }),
        queue,
        workDir: cfg.work_dir,
        log,
      })
    : null;
  if (http) log(`http listening on ${http.url} for ${cfg.http!.public_origin}${cfg.http!.dev_insecure_http ? " (dev_insecure_http)" : ""}`);
  if (cfg.mode !== "shadow" && cfg.mode !== "live") throw new Error(`unknown mode ${cfg.mode}`);
  const ac = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => ac.abort(new Error(sig)));

  const worker = new Worker({ cfg, repos, queue, gh, log });
  const janitor = async () => {
    try {
      const r = await runJanitor(cfg, { queue, inflightJobIds: worker.inflightJobIds(), repos });
      log(`janitor: ${JSON.stringify(r)}`);
    } catch (e) {
      log(`janitor failed: ${(e as Error).message}`);
    }
  };

  await janitor();
  worker.recover(ac.signal);
  const startedAt = new Date();
  const poller = opts.poll
    ? runPoller(
        { cfg, repos, gh, queue, now: () => new Date(), startedAt, log },
        ac.signal,
        e => log(`poll failed: ${e.message}`),
      )
    : Promise.resolve();
  const janitorTimer = setInterval(janitor, JANITOR_MS);
  log(
    `daemon up: ${repos.size} repo(s), concurrency ${cfg.concurrency}, mode ${cfg.mode}, poll ${opts.poll ? "on" : "off"}, review_since ${cfg.review_since ?? startedAt.toISOString()}`,
  );

  while (!ac.signal.aborted) {
    try {
      worker.dispatch(ac.signal);
    } catch (e) {
      log(`dispatch error: ${(e as Error).message}`);
    }
    await Bun.sleep(DISPATCH_MS);
  }
  clearInterval(janitorTimer);
  log("shutting down; jobs in review stay in 'reviewing' and are re-attached on next start");
  await Promise.allSettled([poller, worker.drain()]);
  await http?.stop();
}

function usageError(msg: string): number {
  console.error(`${msg}\n\n${USAGE}`);
  return 2;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
