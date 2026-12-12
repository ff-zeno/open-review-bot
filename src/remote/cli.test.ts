import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commit, completeJob, failJob, finding, httpConfig, makeWorld, REPO_A, REPO_B, TOKENS, type World } from "../http/world.test-helpers.ts";
import { runGit } from "../prepare/mirror.ts";
import { runRemote, type RemoteCommand, type RemoteIO } from "./cli.ts";
import { CLIENT_CONFIG_FILE } from "./config.ts";

// The remote CLI against a live loopback listener backed by the real service and store.

const CLI = join(import.meta.dir, "..", "cli.ts");
type Live = { w: World; url: string; requests: string[]; stop(): Promise<void> };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function live(): Promise<Live> {
  const requests: string[] = [];
  let w: World | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: req => { requests.push(`${req.method} ${new URL(req.url).pathname}`); return w!.handler(req); },
  });
  const url = `http://127.0.0.1:${server.port}`;
  w = await makeWorld(httpConfig({ dev_insecure_http: true, public_origin: url }));
  const l = { w, url, requests, stop: async () => { await server.stop(true); await w!.close(); } };
  cleanups.push(l.stop);
  return l;
}

async function emptyDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "flux-cli-empty-"));
  cleanups.push(() => rm(d, { recursive: true, force: true }));
  return d;
}

type Conn = { url: string; token: string };

/** A client config file in its own temporary directory, outside the command's cwd and HOME. */
function configFile(conn: Conn): string {
  const dir = mkdtempSync(join(tmpdir(), "flux-cli-config-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, CLIENT_CONFIG_FILE);
  writeFileSync(path, JSON.stringify(conn));
  return path;
}

/** The real executable in an empty directory with an empty HOME; the config file sits elsewhere. */
async function cli(url: string, token: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string; cwd: string; home: string }> {
  const cwd = await emptyDir();
  const home = await emptyDir();
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    cwd, stdout: "pipe", stderr: "pipe",
    // Bun's own transpiler cache would otherwise write under HOME; that is the runtime, not the CLI.
    env: { PATH: process.env.PATH ?? "", HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", FLUX_REVIEW_CONFIG: configFile({ url, token }) },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr, cwd, home };
}

function inProcess(conn: Conn, over: Partial<RemoteIO> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: string[] = [];
  const cwd = mkdtempSync(join(tmpdir(), "flux-cli-cwd-"));
  cleanups.push(() => rm(cwd, { recursive: true, force: true }));
  const io: RemoteIO = {
    configPath: configFile(conn),
    cwd,
    fetch: (input: string, init?: RequestInit) => { calls.push(`${init?.method ?? "GET"} ${input}`); return fetch(input, init); },
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    interactive: false,
    readLine: async () => "",
    ...over,
  };
  return { io, out, err, calls, run: (cmd: RemoteCommand, args: string[]) => runRemote(cmd, args, io) };
}

// case: PRV-010
// case: PRV-035
test("submit, review-status and review-result work from an empty directory with no local config or database", async () => {
  const l = await live();
  const submit = await cli(l.url, TOKENS.writer, ["submit", "--repository", REPO_A, "--head", l.w.feat, "--base", l.w.base, "--base-ref", "main", "--yes", "--json"]);
  expect(submit.code, submit.stderr).toBe(0);
  const accepted = JSON.parse(submit.stdout);
  expect(accepted).toMatchObject({ created: true, state: "queued", repository: REPO_A, head_sha: l.w.feat, base_sha: l.w.base, base_ref: "main" });
  // Explicit SHAs: exactly one request, and no ref lookup.
  expect(l.requests).toEqual(["POST /v1/reviews"]);
  completeJob(l.w, accepted.job_id, [finding("Remote finding")]);

  const status = await cli(l.url, TOKENS.writer, ["review-status", accepted.job_id, "--json"]);
  expect(status.code, status.stderr).toBe(0);
  expect(JSON.parse(status.stdout)).toMatchObject({ job_id: accepted.job_id, state: "completed" });
  const result = await cli(l.url, TOKENS.writer, ["review-result", accepted.job_id, "--json"]);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).result.review.findings[0].title).toBe("Remote finding");

  for (const r of [submit, status, result]) {
    expect(await readdir(r.cwd)).toEqual([]);
    expect(await readdir(r.home)).toEqual([]);
  }
  expect(l.requests).toEqual(["POST /v1/reviews", `GET /v1/reviews/${accepted.job_id}`, `GET /v1/reviews/${accepted.job_id}`]);
});

// case: PRV-011
test("failed, unknown and unreachable cases exit nonzero promptly with a JSON error after exactly one request", async () => {
  const l = await live();
  const id = (await l.w.service.submit({ repository: REPO_A, head_sha: l.w.feat, base_sha: l.w.base, base_ref: "main", title: null }));
  if (id.kind !== "accepted") throw new Error(id.kind);
  failJob(l.w, id.status.job_id, "merge_base_missing");
  const env = { url: l.url, token: TOKENS.reader };

  const failed = inProcess(env);
  expect(await failed.run("review-result", [id.status.job_id, "--json"])).toBe(1);
  expect(JSON.parse(failed.out[0]!)).toEqual({ error: "no result: job is failed", job_id: id.status.job_id, state: "failed", reason: "merge_base_missing" });
  expect(failed.calls).toHaveLength(1);

  const unknown = inProcess(env);
  expect(await unknown.run("review-result", ["no-such-job", "--json"])).toBe(1);
  expect(JSON.parse(unknown.out[0]!)).toMatchObject({ error: "not found or not permitted", status: 404 });
  expect(unknown.calls).toHaveLength(1);

  // A port that was just released: nothing listens there.
  const gone = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const downUrl = `http://127.0.0.1:${gone.port}`;
  await gone.stop(true);
  const down = inProcess({ url: downUrl, token: TOKENS.writer });
  const t0 = performance.now();
  expect(await down.run("submit", ["--repository", REPO_A, "--head", l.w.feat, "--base", l.w.base, "--base-ref", "main", "--yes", "--json"])).toBe(1);
  expect(performance.now() - t0).toBeLessThan(5_000);
  expect(JSON.parse(down.out[0]!)).toEqual({ error: "endpoint unreachable" });
  expect(down.calls).toHaveLength(1);
});

// case: PRV-047
test("the token is never sent over plain http to a non-loopback host; https and loopback http still send it", async () => {
  const token = TOKENS.writer;
  const attempt = async (url: string) => {
    const sent: { url: string; auth: string | null }[] = [];
    const out: string[] = [];
    const err: string[] = [];
    const io: RemoteIO = {
      configPath: configFile({ url, token }),
      cwd: tmpdir(),
      // Nothing leaves the process: record what would have been sent.
      fetch: async (input: string, init?: RequestInit) => {
        sent.push({ url: input, auth: new Headers(init?.headers).get("authorization") });
        return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "Content-Type": "application/json" } });
      },
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      interactive: false,
      readLine: async () => "",
    };
    const code = await runRemote("review-status", ["some-job", "--json"], io);
    return { code, sent, printed: [...out, ...err].join("\n") };
  };

  for (const url of ["http://review.example", "http://10.0.0.5:8787", "http://127.0.0.1.evil.example", "http://localhost.evil.example", "ftp://review.example"]) {
    const r = await attempt(url);
    expect(r.code, url).toBe(2);
    expect(r.sent, url).toEqual([]);
    expect(r.printed, url).not.toContain(token);
  }
  for (const url of ["https://review.example", "http://127.0.0.1:8787", "http://localhost:8787"]) {
    const r = await attempt(url);
    expect(r.sent.map(s => s.auth), url).toEqual([`Bearer ${token}`]);
  }
});

test("a url path prefix is kept on the request URL", async () => {
  for (const base of ["https://review.example/prefix", "https://review.example/prefix/"]) {
    const sent: string[] = [];
    const { run } = inProcess(
      { url: base, token: TOKENS.writer },
      {
        fetch: async (input: string) => {
          sent.push(input);
          return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "Content-Type": "application/json" } });
        },
      },
    );
    expect(await run("review-status", ["job-1", "--json"]), base).toBe(1);
    expect(sent, base).toEqual(["https://review.example/prefix/v1/reviews/job-1"]);
  }
});

// case: PRV-031
test("--head-ref submission pins the resolved SHAs, which later pushes to either branch do not change", async () => {
  const l = await live();
  const r = await cli(l.url, TOKENS.writer, ["submit", "--repository", REPO_A, "--head-ref", "feat", "--base-ref", "main", "--yes", "--json"]);
  expect(r.code, r.stderr).toBe(0);
  const job = JSON.parse(r.stdout);
  expect(job).toMatchObject({ head_sha: l.w.feat, base_sha: l.w.mainLater });
  expect(l.requests).toEqual(["GET /v1/refs", "POST /v1/reviews"]);

  // Both branches move on the origin.
  await runGit(["checkout", "feat"], { cwd: l.w.origin });
  const h2 = await commit(l.w.origin, "feat-2.txt");
  await runGit(["checkout", "main"], { cwd: l.w.origin });
  const b2 = await commit(l.w.origin, "main-2.txt");
  expect([h2, b2]).not.toContain(job.head_sha);

  completeJob(l.w, job.job_id);
  const status = await cli(l.url, TOKENS.writer, ["review-status", job.job_id, "--json"]);
  expect(JSON.parse(status.stdout)).toMatchObject({ head_sha: l.w.feat, base_sha: l.w.mainLater });
  const result = await cli(l.url, TOKENS.writer, ["review-result", job.job_id, "--json"]);
  const body = JSON.parse(result.stdout);
  expect([body.head_sha, body.base_sha, body.result.review.head_sha]).toEqual([l.w.feat, l.w.mainLater, l.w.feat]);
});

// case: PRV-034
test("a branch that exists only locally is reported unavailable and creates no job", async () => {
  const l = await live();
  // A developer clone with an unpushed branch; submit runs inside it and takes the repository and branch from it.
  const clone = await emptyDir();
  await runGit(["clone", "--quiet", l.w.origin, clone]);
  await runGit(["remote", "set-url", "origin", `git@github.com:${REPO_A}.git`], { cwd: clone });
  await runGit(["checkout", "-b", "local-only"], { cwd: clone });
  await commit(clone, "local.txt");
  const c = inProcess({ url: l.url, token: TOKENS.writer }, { cwd: clone });
  expect(await c.run("submit", ["--base-ref", "main", "--json"])).toBe(1);
  expect(JSON.parse(c.out[0]!)).toMatchObject({ error: "unprocessable", status: 422, reason: "head_ref_unavailable" });
  expect(l.requests).toEqual(["GET /v1/refs"]);
  expect(l.w.queue.listJobs({ repositories: [REPO_A], limit: 100 })).toEqual([]);
});

test("submit inside a checkout reviews its GitHub repository and pushed branch, and warns about unpushed commits", async () => {
  const l = await live();
  const clone = await emptyDir();
  await runGit(["clone", "--quiet", l.w.origin, clone]);
  await runGit(["remote", "set-url", "origin", `https://github.com/${REPO_A}.git`], { cwd: clone });
  await runGit(["checkout", "feat"], { cwd: clone });
  const c = inProcess({ url: l.url, token: TOKENS.writer }, { cwd: clone });
  expect(await c.run("submit", ["--base-ref", "main", "--yes", "--json"])).toBe(0);
  expect(JSON.parse(c.out[0]!)).toMatchObject({ created: true, repository: REPO_A, head_sha: l.w.feat, base_sha: l.w.mainLater });
  expect(c.err).toEqual([]);

  const unpushed = await commit(clone, "unpushed.txt");
  const again = inProcess({ url: l.url, token: TOKENS.writer }, { cwd: clone });
  expect(await again.run("submit", ["--base-ref", "main", "--yes", "--json"])).toBe(0);
  expect(JSON.parse(again.out[0]!)).toMatchObject({ created: false, head_sha: l.w.feat });
  expect(again.err).toEqual([`warning: local feat is at ${unpushed.slice(0, 12)} but GitHub has ${l.w.feat.slice(0, 12)}; the review uses GitHub's commit`]);
});

test("submit derives its title from the resolved head and force starts a separate review", async () => {
  const l = await live();
  const args = ["--repository", REPO_A, "--head-ref", "feat", "--base-ref", "main", "--yes", "--json"];
  const first = inProcess({ url: l.url, token: TOKENS.writer });
  expect(await first.run("submit", args)).toBe(0);
  const original = JSON.parse(first.out[0]!);
  const subject = (await runGit(["show", "-s", "--format=%s", l.w.feat], { cwd: l.w.origin })).stdout.trim();
  expect(l.w.queue.get(original.job_id)?.title).toBe(`feat: ${subject}`);
  const reused = inProcess({ url: l.url, token: TOKENS.writer });
  expect(await reused.run("submit", args)).toBe(0);
  expect(JSON.parse(reused.out[0]!)).toMatchObject({ job_id: original.job_id, created: false });
  const forced = inProcess({ url: l.url, token: TOKENS.writer });
  const forcedCode = await forced.run("submit", [...args, "--force", "--title", "Explicit title"]);
  expect(forcedCode, JSON.stringify({ out: forced.out, err: forced.err, logs: l.w.logs })).toBe(0);
  const next = JSON.parse(forced.out[0]!);
  expect(next.created).toBe(true);
  expect(next.job_id).not.toBe(original.job_id);
  expect(l.w.queue.get(next.job_id)?.title).toBe("Explicit title");
  const invalid = inProcess({ url: l.url, token: TOKENS.writer });
  expect(await invalid.run("reviews", ["--force", "--json"])).toBe(2);
  expect(invalid.calls).toEqual([]);
});

test("submit outside a GitHub checkout or on a detached HEAD asks for the missing flag and sends nothing", async () => {
  const l = await live();
  const plain = inProcess({ url: l.url, token: TOKENS.writer });
  expect(await plain.run("submit", ["--base-ref", "main", "--json"])).toBe(2);
  expect(JSON.parse(plain.out[0]!).error).toContain("--repository");
  expect(await plain.run("submit", ["--repository", REPO_A, "--head", l.w.feat, "--base-ref", "main", "--json"])).toBe(2);
  expect(JSON.parse(plain.out[1]!).error).toBe("usage");

  const clone = await emptyDir();
  await runGit(["clone", "--quiet", l.w.origin, clone]);
  await runGit(["remote", "set-url", "origin", `git@github.com:${REPO_A}.git`], { cwd: clone });
  await runGit(["checkout", "--detach", "HEAD"], { cwd: clone });
  const detached = inProcess({ url: l.url, token: TOKENS.writer }, { cwd: clone });
  expect(await detached.run("submit", ["--base-ref", "main", "--json"])).toBe(2);
  expect(JSON.parse(detached.out[0]!).error).toContain("--head-ref");
  expect(l.requests).toEqual([]);
});

test("a missing or incomplete config file stops every command before any request", async () => {
  for (const content of [null, "{", JSON.stringify({ url: "https://review.example" }), JSON.stringify({ token: "t" })]) {
    const sent: string[] = [];
    const dir = await emptyDir();
    const path = join(dir, CLIENT_CONFIG_FILE);
    if (content !== null) writeFileSync(path, content);
    const c = inProcess({ url: "https://unused.example", token: "unused" }, { configPath: path, fetch: async (input: string) => { sent.push(input); return new Response("{}"); } });
    expect(await c.run("review-status", ["job-1", "--json"]), String(content)).toBe(2);
    const error = JSON.parse(c.out[0]!).error;
    expect(error, String(content)).toContain(path);
    if (content === null) expect(error).toContain("install.sh");
    expect(sent).toEqual([]);
  }
});

// case: MRA-002
test("review-status includes by name in human output and requested_by in JSON", async () => {
  const l = await live();
  const accepted = await l.w.service.submit({ repository: REPO_A, head_sha: l.w.feat, base_sha: l.w.base, base_ref: "main", title: null, requested_by: "writer" });
  if (accepted.kind !== "accepted") throw new Error(accepted.kind);
  const env = { url: l.url, token: TOKENS.writer };
  const human = inProcess(env);
  expect(await human.run("review-status", [accepted.status.job_id])).toBe(0);
  expect(human.out[0]).toContain(` by writer `);
  const json = inProcess(env);
  expect(await json.run("review-status", [accepted.status.job_id, "--json"])).toBe(0);
  expect(JSON.parse(json.out[0]!)).toMatchObject({ job_id: accepted.status.job_id, requested_by: "writer" });
});

// case: MRA-006
test("submit --yes starts a review without a confirmation prompt", async () => {
  const l = await live();
  const r = await cli(l.url, TOKENS.writer, ["submit", "--repository", REPO_A, "--head", l.w.feat, "--base", l.w.base, "--base-ref", "main", "--yes", "--json"]);
  expect(r.code, r.stderr).toBe(0);
  expect(r.stderr).not.toContain("Start review?");
  expect(l.requests).toEqual(["POST /v1/reviews"]);
  expect(JSON.parse(r.stdout)).toMatchObject({ created: true, state: "queued" });
});

// case: MRA-007
test("an interactive yes starts the review after a one-line summary", async () => {
  const l = await live();
  const env = { url: l.url, token: TOKENS.writer };
  const c = inProcess(env, { interactive: true, readLine: async () => "y" });
  expect(await c.run("submit", ["--repository", REPO_A, "--head", l.w.feat, "--base", l.w.base, "--base-ref", "main"])).toBe(0);
  expect(c.err.some(line => line.includes(l.w.feat.slice(0, 12)) && line.includes(`main@${l.w.base.slice(0, 12)}`))).toBe(true);
  expect(c.err).toContain("Start review? [y/N]");
  expect(l.requests).toEqual(["POST /v1/reviews"]);
});

// case: MRA-008
test("declining the confirmation prompt cancels without starting a review", async () => {
  const l = await live();
  const env = { url: l.url, token: TOKENS.writer };
  const c = inProcess(env, { interactive: true, readLine: async () => "n" });
  expect(await c.run("submit", ["--repository", REPO_A, "--head", l.w.feat, "--base", l.w.base, "--base-ref", "main"])).toBe(1);
  expect(c.err).toContain("cancelled");
  expect(l.requests).toEqual([]);
  expect(l.w.queue.listJobs({ repositories: [REPO_A], limit: 100 })).toEqual([]);
});

// case: MRA-009
test("non-interactive submit without --yes refuses to start a review", async () => {
  const l = await live();
  const human = await cli(l.url, TOKENS.writer, ["submit", "--repository", REPO_A, "--head", l.w.feat, "--base", l.w.base, "--base-ref", "main"]);
  expect(human.code).toBe(2);
  expect(human.stderr).toContain("confirmation required");
  expect(human.stderr).toContain("--yes");
  expect(l.requests).toEqual([]);
  const json = await cli(l.url, TOKENS.writer, ["submit", "--repository", REPO_A, "--head", l.w.feat, "--base", l.w.base, "--base-ref", "main", "--json"]);
  expect(json.code).toBe(2);
  expect(JSON.parse(json.stdout)).toEqual({ error: "confirmation required", detail: "rerun with --yes after you confirm" });
  expect(l.requests).toEqual([]);
  expect(l.w.queue.listJobs({ repositories: [REPO_A], limit: 100 })).toEqual([]);
});

// case: MRA-010
test("resolving a head ref does not start a review if confirmation is refused", async () => {
  const l = await live();
  const env = { url: l.url, token: TOKENS.writer };
  const c = inProcess(env, { interactive: true, readLine: async () => "n" });
  expect(await c.run("submit", ["--repository", REPO_A, "--head-ref", "feat", "--base-ref", "main"])).toBe(1);
  expect(c.err.some(line => line.includes(l.w.feat.slice(0, 12)) && line.includes(`main@${l.w.mainLater.slice(0, 12)}`))).toBe(true);
  expect(c.err).toContain("cancelled");
  expect(l.requests).toEqual(["GET /v1/refs"]);
  expect(l.w.queue.listJobs({ repositories: [REPO_A], limit: 100 })).toEqual([]);
});

// case: MRA-011
test("review-status and review-result never prompt and never start a review", async () => {
  const l = await live();
  const accepted = await l.w.service.submit({ repository: REPO_A, head_sha: l.w.feat, base_sha: l.w.base, base_ref: "main", title: null, requested_by: "writer" });
  if (accepted.kind !== "accepted") throw new Error(accepted.kind);
  completeJob(l.w, accepted.status.job_id);
  const env = { url: l.url, token: TOKENS.writer };
  let prompted = false;
  const io = { interactive: true, readLine: async () => { prompted = true; return "y"; } };
  const status = inProcess(env, io);
  expect(await status.run("review-status", [accepted.status.job_id])).toBe(0);
  const result = inProcess(env, io);
  expect(await result.run("review-result", [accepted.status.job_id])).toBe(0);
  expect(prompted).toBe(false);
  expect(status.err).not.toContain("Start review?");
  expect(result.err).not.toContain("Start review?");
  expect(l.requests.every(r => r.startsWith("GET "))).toBe(true);
  expect(l.requests.some(r => r.startsWith("POST "))).toBe(false);
});

async function githubClone(origin: string, repo: string): Promise<string> {
  const clone = await emptyDir();
  await runGit(["clone", "--quiet", origin, clone]);
  await runGit(["remote", "set-url", "origin", `https://github.com/${repo}.git`], { cwd: clone });
  return clone;
}

const printed = (c: { out: string[]; err: string[] }) => [...c.out, ...c.err].join("\n");

// case: RCL-001
test("check names identity, submit repos, dashboard, checkout and settings, and never prints the token", async () => {
  const l = await live();
  const clone = await githubClone(l.w.origin, REPO_A);
  const c = inProcess({ url: l.url, token: TOKENS.writer }, { cwd: clone });
  expect(await c.run("check", ["--json"])).toBe(0);
  const body = JSON.parse(c.out[0]!);
  expect(body.identity).toBe("writer");
  expect(body.repositories).toEqual([{ repository: REPO_A, can_submit: true, base_refs: ["main"] }]);
  expect(body.dashboard_url).toBe(`${l.url}/`);
  expect(body.checkout).toContain("open-review-bot");
  expect(body.settings).toBe(c.io.configPath);
  expect(body.current_repository).toEqual({ repository: REPO_A, covered: true, can_submit: true });
  expect(printed(c)).not.toContain(TOKENS.writer);
  expect(l.requests).toEqual(["GET /v1/me"]);

  const human = inProcess({ url: l.url, token: TOKENS.writer }, { cwd: clone });
  expect(await human.run("check", [])).toBe(0);
  expect(human.out.join("\n")).toContain("writer");
  expect(human.out.join("\n")).toContain(`${REPO_A} (main)`);
  expect(human.out.join("\n")).toContain(`${l.url}/`);
  expect(human.out.join("\n")).toMatch(/ok  checkout /);
  expect(human.out.join("\n")).toMatch(/ok  settings /);
  expect(printed(human)).not.toContain(TOKENS.writer);
});

// case: RCL-003
test("submit --dry-run prints the review target and never POSTs", async () => {
  const l = await live();
  const c = inProcess({ url: l.url, token: TOKENS.writer });
  expect(await c.run("submit", ["--repository", REPO_A, "--head", l.w.feat, "--base", l.w.base, "--base-ref", "main", "--dry-run"])).toBe(0);
  expect(c.out[0]).toContain(REPO_A);
  expect(c.out[0]).toContain(l.w.feat.slice(0, 12));
  expect(c.out[0]).toContain(l.w.base.slice(0, 12));
  expect(l.requests).toEqual([]);
  expect(c.err).not.toContain("Start review?");
});

// case: RCL-004
test("reviews lists only repositories the identity can read", async () => {
  const l = await live();
  const visible = await l.w.service.submit({ repository: REPO_A, head_sha: l.w.feat, base_sha: l.w.base, base_ref: "main", title: "Visible", requested_by: "writer" });
  const hidden = await l.w.service.submit({ repository: REPO_B, head_sha: l.w.feat2, base_sha: l.w.base, base_ref: "main", title: "Secret", requested_by: "bravo" });
  if (visible.kind !== "accepted" || hidden.kind !== "accepted") throw new Error("submit");
  const c = inProcess({ url: l.url, token: TOKENS.writer });
  expect(await c.run("reviews", ["--json"])).toBe(0);
  const reviews = JSON.parse(c.out[0]!).reviews as Array<{ job_id: string; repository: string }>;
  expect(reviews.map(r => r.job_id)).toEqual([visible.status.job_id]);
  expect(reviews.some(r => r.repository === REPO_B)).toBe(false);
  expect(printed(c)).not.toContain("Secret");
  expect(printed(c)).not.toContain(REPO_B);
});

// case: RCL-006
// case: RCL-010
test("check fails when this GitHub origin is not covered", async () => {
  const l = await live();
  const clone = await githubClone(l.w.origin, "other-team/secret");
  const c = inProcess({ url: l.url, token: TOKENS.writer }, { cwd: clone });
  expect(await c.run("check", [])).toBe(1);
  expect(printed(c)).toContain("other-team/secret");
  expect(printed(c)).toMatch(/not covered|cannot be submitted|grant access/);
  expect(printed(c)).not.toMatch(/^ok  repository /m);
  expect(printed(c)).not.toContain(TOKENS.writer);
});

// case: RCL-006
// case: RCL-011
test("check fails when this repository is view-only", async () => {
  const l = await live();
  const clone = await githubClone(l.w.origin, REPO_A);
  const c = inProcess({ url: l.url, token: TOKENS.reader }, { cwd: clone });
  expect(await c.run("check", [])).toBe(1);
  expect(printed(c)).toContain(REPO_A);
  expect(printed(c)).toMatch(/not submittable|cannot be submitted|grant submit/);
  expect(printed(c)).not.toMatch(/ok  repository .* can submit/);
  expect(printed(c)).not.toContain(TOKENS.reader);
});

// case: RCL-007
test("check fails on a missing settings file without claiming the server is fine", async () => {
  const dir = await emptyDir();
  const path = join(dir, CLIENT_CONFIG_FILE);
  const sent: string[] = [];
  const c = inProcess({ url: "https://unused.example", token: "unused" }, {
    configPath: path,
    fetch: async (input: string) => { sent.push(input); return new Response("{}"); },
  });
  expect(await c.run("check", [])).toBe(2);
  expect(printed(c)).toContain("install.sh");
  expect(printed(c)).not.toMatch(/ok  server /);
  expect(printed(c)).not.toMatch(/ok  identity /);
  expect(printed(c)).not.toMatch(/ok  reachable/);
  expect(sent).toEqual([]);
});

// case: RCL-008
test("check fails with a network next step when the server cannot be reached", async () => {
  const c = inProcess(
    { url: "https://review.example", token: TOKENS.writer },
    { fetch: async () => { throw new Error("offline"); } },
  );
  expect(await c.run("check", [])).toBe(1);
  expect(printed(c)).toMatch(/server is running|VPN/);
  expect(printed(c)).not.toContain(TOKENS.writer);
  expect(printed(c)).not.toMatch(/ok  identity /);
});

// case: RCL-009
// case: RCL-012
test("check reports earlier steps ok then stops at a rejected token", async () => {
  const l = await live();
  const c = inProcess({ url: l.url, token: "fr_wrong_token_00000000000000000000" });
  expect(await c.run("check", [])).toBe(1);
  expect(c.out.join("\n")).toMatch(/ok  checkout /);
  expect(c.out.join("\n")).toMatch(/ok  settings /);
  expect(c.out.join("\n")).toMatch(/ok  server /);
  expect(c.out.join("\n")).toMatch(/ok  reachable/);
  expect(c.err.join("\n")).toMatch(/token rejected|install\.sh --reset/);
  expect(printed(c)).not.toMatch(/ok  identity /);
  expect(printed(c)).not.toMatch(/ok  submit /);
  expect(printed(c)).not.toMatch(/ok  dashboard /);
  expect(printed(c)).not.toContain("fr_wrong_token_00000000000000000000");
});

// case: RCL-013
test("dashboard prints the URL and says to sign in with the same token", async () => {
  const l = await live();
  const c = inProcess({ url: l.url, token: TOKENS.writer });
  expect(await c.run("dashboard", [])).toBe(0);
  expect(c.out[0]).toBe(`${l.url}/`);
  expect(c.out[1]).toMatch(/sign in with the same token/i);
  expect(printed(c)).not.toContain(TOKENS.writer);
  expect(l.requests).toEqual(["GET /v1/me"]);
});

// case: RCL-014
test("reviews lists newest first with job, state, repository, kind, requester, time and title", async () => {
  const l = await live();
  const older = await l.w.service.submit({ repository: REPO_A, head_sha: l.w.feat, base_sha: l.w.base, base_ref: "main", title: "Older topic", requested_by: "writer" });
  if (older.kind !== "accepted") throw new Error(older.kind);
  l.w.queue.db.run("UPDATE jobs SET created_at = ? WHERE id = ?", ["2026-10-22T09:00:00.000Z", older.status.job_id]);
  l.w.queue.enqueue({ repo: REPO_A, pr: 9, head_sha: l.w.feat2, base_sha: l.w.base, base_ref: "main", title: "A PR" });
  const c = inProcess({ url: l.url, token: TOKENS.writer });
  expect(await c.run("reviews", [])).toBe(0);
  expect(c.out).toHaveLength(2);
  expect(c.out[0]).toContain("PR#9");
  expect(c.out[0]).toContain("A PR");
  expect(c.out[1]).toContain(older.status.job_id);
  expect(c.out[1]).toContain("queued");
  expect(c.out[1]).toContain(REPO_A);
  expect(c.out[1]).toContain("pre_pr");
  expect(c.out[1]).toContain("writer");
  expect(c.out[1]).toContain("Older topic");
});

// case: RCL-015
test("reviews can filter by repository, state and limit without leaking hidden repos", async () => {
  const l = await live();
  const a1 = await l.w.service.submit({ repository: REPO_A, head_sha: l.w.feat, base_sha: l.w.base, base_ref: "main", title: "A1", requested_by: "both" });
  if (a1.kind !== "accepted") throw new Error(a1.kind);
  completeJob(l.w, a1.status.job_id);
  const a2 = await l.w.service.submit({ repository: REPO_A, head_sha: l.w.feat2, base_sha: l.w.base, base_ref: "main", title: "A2", requested_by: "both" });
  const b = await l.w.service.submit({ repository: REPO_B, head_sha: l.w.feat, base_sha: l.w.base, base_ref: "main", title: "B", requested_by: "both" });
  if (a2.kind !== "accepted" || b.kind !== "accepted") throw new Error("submit");
  l.w.queue.enqueue({ repo: "other-team/secret", pr: 1, head_sha: l.w.feat, base_sha: l.w.base, base_ref: "main", title: "Secret" });
  const c = inProcess({ url: l.url, token: TOKENS.both });
  expect(await c.run("reviews", ["--repository", REPO_A, "--state", "queued", "--limit", "1", "--json"])).toBe(0);
  const reviews = JSON.parse(c.out[0]!).reviews as Array<{ job_id: string; repository: string; state: string; title: string | null }>;
  expect(reviews).toHaveLength(1);
  expect(reviews[0]).toMatchObject({ job_id: a2.status.job_id, repository: REPO_A, state: "queued" });
  expect(printed(c)).not.toContain("other-team/secret");
  expect(printed(c)).not.toContain("Secret");
});

// case: RCL-016
test("submit --dry-run warns when local commits are not on GitHub and still does not POST", async () => {
  const l = await live();
  const clone = await githubClone(l.w.origin, REPO_A);
  await runGit(["checkout", "feat"], { cwd: clone });
  await commit(clone, "unpushed.txt");
  const c = inProcess({ url: l.url, token: TOKENS.writer }, { cwd: clone });
  expect(await c.run("submit", ["--base-ref", "main", "--dry-run", "--json"])).toBe(0);
  const body = JSON.parse(c.out[0]!);
  expect(body).toMatchObject({ dry_run: true, repository: REPO_A, base_ref: "main", head_sha: l.w.feat, base_sha: l.w.mainLater });
  expect(c.err.join("\n")).toMatch(/warning: local feat is at .* but GitHub has/);
  expect(l.requests).toEqual(["GET /v1/refs"]);
  expect(l.requests.some(r => r.startsWith("POST "))).toBe(false);
});

// case: RCL-002 — install.sh no longer writes harness skill dirs; covered by smoke of install.sh, not source-text asserts
// case: RCL-005 — skill tells the agent not to handle the token; covered by smoke of the skill, not source-text asserts
// case: RCL-017 — skill finds the checkout via `open-review-bot check` or install.sh + SKILL.md; covered by smoke
// case: RCL-018
test("rehearsal check, dashboard, reviews and dry-run never start a review", async () => {
  const l = await live();
  const clone = await githubClone(l.w.origin, REPO_A);
  const env = { url: l.url, token: TOKENS.writer };
  const check = inProcess(env, { cwd: clone });
  expect(await check.run("check", ["--json"])).toBe(0);
  const dash = inProcess(env);
  expect(await dash.run("dashboard", [])).toBe(0);
  expect(dash.out[0]).toBe(`${l.url}/`);
  const list = inProcess(env);
  expect(await list.run("reviews", ["--limit", "3"])).toBe(0);
  const dry = inProcess(env, { cwd: clone });
  expect(await dry.run("submit", ["--base-ref", "main", "--dry-run", "--json"])).toBe(0);
  expect(JSON.parse(dry.out[0]!).dry_run).toBe(true);
  expect(l.requests.every(r => r.startsWith("GET "))).toBe(true);
  expect(l.requests.some(r => r.startsWith("POST "))).toBe(false);
});

// case: RRT-004
// case: RRT-007
// case: RRT-014
test("review-result human output is a priority summary plus the report URL", async () => {
  const l = await live();
  const accepted = await l.w.service.submit({ repository: REPO_A, head_sha: l.w.feat, base_sha: l.w.base, base_ref: "main", title: null, requested_by: "writer" });
  if (accepted.kind !== "accepted") throw new Error(accepted.kind);
  completeJob(l.w, accepted.status.job_id, [
    finding("Needs a fix", { priority: "P1", file: "feat.txt", line: 1 }),
    finding("Minor polish", { priority: "P3", file: "feat.txt", line: 2 }),
  ]);
  const env = { url: l.url, token: TOKENS.writer };
  const human = inProcess(env);
  expect(await human.run("review-result", [accepted.status.job_id])).toBe(0);
  const text = human.out.join("\n");
  expect(text).toContain("needs attention");
  expect(text).toContain("F001");
  expect(text).toContain("P1");
  expect(text).toContain("feat.txt:1");
  expect(text).toContain("Needs a fix");
  expect(text).toContain("1 minor");
  expect(text).toContain(`Report: ${l.url}/reviews/${accepted.status.job_id}`);
  expect(text).not.toContain("## Review");

  const json = inProcess(env);
  expect(await json.run("review-result", [accepted.status.job_id, "--json"])).toBe(0);
  const body = JSON.parse(json.out[0]!);
  expect(body.result.report.url).toBe(`${l.url}/reviews/${accepted.status.job_id}`);
  expect(body.result.report.counts).toEqual({ P0: 0, P1: 1, P2: 0, P3: 1 });
  expect(body.result.report.findings[0].id).toBe("F001");
});

// case: RRT-006
// case: RRT-007
// case: RRT-011
// case: RRT-015
// case: RRT-017
test("triage outputs structured JSON by default, supports --out and --html, and refuses incomplete reviews", async () => {
  const l = await live();
  const accepted = await l.w.service.submit({ repository: REPO_A, head_sha: l.w.feat, base_sha: l.w.base, base_ref: "main", title: null, requested_by: "writer" });
  if (accepted.kind !== "accepted") throw new Error(accepted.kind);
  const env = { url: l.url, token: TOKENS.writer };
  const early = inProcess(env);
  expect(await early.run("triage", [accepted.status.job_id])).toBe(1);
  expect(early.err.join("\n")).toContain("no result");

  completeJob(l.w, accepted.status.job_id, [
    finding("Needs a fix", { priority: "P1", file: "feat.txt", line: 1 }),
    finding("Minor polish", { priority: "P3" }),
  ]);
  const done = inProcess(env);
  expect(await done.run("triage", [accepted.status.job_id])).toBe(0);
  expect(await readdir(done.io.cwd)).toEqual([]);
  const legacyViewer = ["lav", "ish"].join("");
  const stdout = done.out.join("\n");
  expect(stdout.toLowerCase()).not.toContain(legacyViewer);
  const model = JSON.parse(done.out[0]!);
  expect(model).toMatchObject({
    schema_version: 1,
    job_id: accepted.status.job_id,
    repository: REPO_A,
    counts: { P0: 0, P1: 1, P2: 0, P3: 1 },
  });
  expect(model.needs_attention).toHaveLength(1);
  expect(model.needs_attention[0]).toMatchObject({ id: "F001", priority: "P1", minor: false, title: "Needs a fix", file: "feat.txt", line: 1 });
  expect(model.minor).toHaveLength(1);
  expect(model.minor[0]).toMatchObject({ id: "F002", priority: "P3", minor: true, title: "Minor polish" });
  expect(model.findings).toHaveLength(2);

  const outExport = inProcess(env);
  expect(await outExport.run("triage", [accepted.status.job_id, "--out", "out/triage.json"])).toBe(0);
  const outPath = join(outExport.io.cwd, "out/triage.json");
  expect(outExport.out).toEqual([outPath]);
  const written = JSON.parse(await Bun.file(outPath).text());
  expect(written.job_id).toBe(accepted.status.job_id);
  expect(written.findings).toHaveLength(2);

  const htmlExport = inProcess(env);
  expect(await htmlExport.run("triage", [accepted.status.job_id, "--html", "out/triage.html"])).toBe(0);
  const htmlPath = join(htmlExport.io.cwd, "out/triage.html");
  expect(htmlExport.out).toEqual([htmlPath]);
  expect(htmlExport.out.join("\n").toLowerCase()).not.toContain(legacyViewer);
  const html = await Bun.file(htmlPath).text();
  expect(html).toContain("F001");
  expect(html).toContain('id="theme"');
  expect(html).toContain('id="export-panel"');
  expect(html).toContain("open-review-bot-triage");
  expect(html.toLowerCase()).not.toContain(legacyViewer);
  expect(html).not.toContain("flux-triage");
  expect(html).toContain(accepted.status.job_id);
  const data = JSON.parse(html.slice(html.indexOf(">", html.indexOf("id=\"triage-data\"")) + 1, html.indexOf("</script>", html.indexOf("id=\"triage-data\""))));
  expect(data.job_id).toBe(accepted.status.job_id);
  expect(data.findings[0]).toMatchObject({ id: "F001", priority: "P1", minor: false });
});

test("submit truncates derived default title to 256 code points", async () => {
  const l = await live();
  const clone = await emptyDir();
  await runGit(["clone", "--quiet", l.w.origin, clone]);
  await runGit(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "🚀".repeat(260)], { cwd: clone });
  const head = (await runGit(["rev-parse", "HEAD"], { cwd: clone })).stdout.trim();
  await runGit(["push", "--quiet", "origin", `${head}:refs/heads/long-title`], { cwd: clone });
  await runGit(["remote", "set-url", "origin", `git@github.com:${REPO_A}.git`], { cwd: clone });
  const c = inProcess({ url: l.url, token: TOKENS.writer }, { cwd: clone });
  expect(await c.run("submit", ["--head-ref", "long-title", "--base-ref", "main", "--yes", "--json"])).toBe(0);
  const out = JSON.parse(c.out[0]!);
  const title = l.w.queue.get(out.job_id)?.title ?? "";
  expect([...title]).toHaveLength(256);
  expect(title.startsWith("long-title: 🚀")).toBe(true);
});
