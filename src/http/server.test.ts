import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runJanitor } from "../janitor/index.ts";
import { mirrorDir, parseHttp, runDir } from "../lib/config.ts";
import { collectRunCost } from "../metrics/run-cost.ts";
import { prepareJob } from "../prepare/index.ts";
import { commit, completeJob, failJob, finding, httpConfig, makeWorld, REPO_A, REPO_B, TOKENS, type World } from "./world.test-helpers.ts";

const ORIGIN = "https://review.example.test";
const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});
async function world(http = httpConfig()): Promise<World> {
  const w = await makeWorld(http);
  worlds.push(w);
  return w;
}

type Call = { status: number; body: any; headers: Headers; text: string };
async function send(w: World, method: string, path: string, opts: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string>; host?: string } = {}): Promise<Call> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.raw !== undefined) body = opts.raw;
  else if (opts.body !== undefined) { body = JSON.stringify(opts.body); headers["Content-Type"] = "application/json"; }
  const res = await w.handler(new Request(`${opts.host ?? ORIGIN}${path}`, { method, headers, body }));
  const text = await res.text();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  return { status: res.status, body: parsed, headers: res.headers, text };
}

const submitBody = (w: World, over: Record<string, unknown> = {}) => ({ repository: REPO_A, head_sha: w.feat, base_sha: w.base, base_ref: "main", ...over });

async function login(w: World, token: string): Promise<string> {
  const res = await w.handler(new Request(`${ORIGIN}/login`, {
    method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }).toString(),
  }));
  expect(res.status).toBe(303);
  const set = res.headers.get("set-cookie")!;
  return set.split(";")[0]!;
}

const jobCount = (w: World) => (w.queue.db.query("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n;

// case: PRV-001
test("a reader of one repository sees nothing of another repository's jobs, and a guessed id looks nonexistent", async () => {
  const w = await world();
  const a = (await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w) })).body.job_id as string;
  const b = (await send(w, "POST", "/v1/reviews", { token: TOKENS.bravo, body: submitBody(w, { repository: REPO_B, head_sha: w.feat2 }) })).body.job_id as string;
  completeJob(w, a);
  completeJob(w, b, [finding("Bravo secret finding")]);

  const list = await send(w, "GET", "/v1/reviews", { token: TOKENS.reader });
  expect(list.body.reviews.map((r: { job_id: string }) => r.job_id)).toEqual([a]);
  const filtered = await send(w, "GET", `/v1/reviews?repository=${encodeURIComponent(REPO_B)}`, { token: TOKENS.reader });
  expect(filtered.body.reviews).toEqual([]);

  const guessed = await send(w, "GET", `/v1/reviews/${b}`, { token: TOKENS.reader });
  const unknown = await send(w, "GET", `/v1/reviews/${b.replace(/.$/, c => (c === "0" ? "1" : "0"))}`, { token: TOKENS.reader });
  expect([guessed.status, guessed.text]).toEqual([unknown.status, unknown.text]);
  expect(guessed.status).toBe(404);

  const cookie = await login(w, TOKENS.reader);
  const dash = await w.handler(new Request(`${ORIGIN}/`, { headers: { Cookie: cookie } }));
  const html = await dash.text();
  expect(html).toContain(a);
  expect(html).not.toContain(b);
  expect(html).not.toContain(REPO_B);
  const sumB = await w.handler(new Request(`${ORIGIN}/reviews/${b}/summary.txt`, { headers: { Cookie: cookie } }));
  const sumX = await w.handler(new Request(`${ORIGIN}/reviews/no-such-job/summary.txt`, { headers: { Cookie: cookie } }));
  expect([sumB.status, await sumB.text()]).toEqual([sumX.status, await sumX.text()]);
});

// case: PRV-002
test("submit privilege without read creates nothing and looks like an unavailable repository", async () => {
  const w = await world();
  const refused = await send(w, "POST", "/v1/reviews", { token: TOKENS.submitOnly, body: submitBody(w) });
  const unconfigured = await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w, { repository: "acme/nowhere" }) });
  expect(refused.status).toBe(404);
  expect([refused.status, refused.text]).toEqual([unconfigured.status, unconfigured.text]);
  expect(jobCount(w)).toBe(0);
});

// case: PRV-003
test("a read-only identity cannot submit by API or by browser session, and the dashboard offers no submission", async () => {
  const w = await world();
  const api = await send(w, "POST", "/v1/reviews", { token: TOKENS.reader, body: submitBody(w) });
  expect(api.status).toBe(404);
  const cookie = await login(w, TOKENS.reader);
  const html = await (await w.handler(new Request(`${ORIGIN}/`, { headers: { Cookie: cookie } }))).text();
  const forms = [...html.matchAll(/<form[^>]*action="([^"]+)"/g)].map(m => m[1]);
  expect(forms).toEqual(["/logout"]);
  // Cookies never authenticate the API, even same-origin.
  const viaCookie = await send(w, "POST", "/v1/reviews", { body: submitBody(w), headers: { Cookie: cookie, Origin: ORIGIN } });
  expect(viaCookie.status).toBe(401);
  const postRoot = await w.handler(new Request(`${ORIGIN}/`, { method: "POST", headers: { Cookie: cookie, Origin: ORIGIN } }));
  expect(postRoot.status).toBe(405);
  expect(jobCount(w)).toBe(0);
});

// case: PRV-004
test("missing, wrong, near-miss and header-only identities are all unauthenticated", async () => {
  const w = await world();
  const near = TOKENS.writer.slice(0, -1) + (TOKENS.writer.endsWith("1") ? "2" : "1");
  const attempts: Record<string, string>[] = [
    {},
    { Authorization: "Bearer not-a-token" },
    { Authorization: `Bearer ${near}` },
    { Authorization: `Basic ${btoa(`writer:${TOKENS.writer}`)}` },
    { "Tailscale-User-Login": "writer@example.com", "Tailscale-User-Name": "writer", "X-Forwarded-User": "writer" },
  ];
  for (const headers of attempts) {
    for (const [method, path] of [["GET", "/v1/reviews"], ["POST", "/v1/reviews"], ["GET", "/v1/me"], ["GET", `/v1/refs?repository=${REPO_A}&head_ref=feat&base_ref=main`]] as const) {
      const r = await send(w, method, path, { headers, ...(method === "POST" ? { body: submitBody(w) } : {}) });
      expect(r.status, `${method} ${path} ${JSON.stringify(headers)}`).toBe(401);
    }
  }
  const dash = await w.handler(new Request(`${ORIGIN}/`, { headers: { "Tailscale-User-Login": "writer@example.com" } }));
  expect(dash.status).toBe(303);
  expect(jobCount(w)).toBe(0);
});

// case: PRV-005
test("the plaintext token never reaches logs, the store, rendered pages or failure responses", async () => {
  const w = await world();
  const seen: string[] = [];
  const ok = await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w, { title: "token check" }) });
  seen.push(ok.text, JSON.stringify([...ok.headers]));
  completeJob(w, ok.body.job_id);
  for (const r of [
    await send(w, "GET", `/v1/reviews/${ok.body.job_id}`, { token: TOKENS.writer }),
    await send(w, "GET", "/v1/reviews?limit=0", { token: TOKENS.writer }),
    await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, raw: "{not json" }),
    await send(w, "GET", "/v1/reviews", { token: `${TOKENS.writer}x` }),
    await send(w, "GET", `/v1/refs?repository=${REPO_A}&head_ref=nope&base_ref=main`, { token: TOKENS.writer }),
  ]) seen.push(r.text, JSON.stringify([...r.headers]));
  const failed = await w.handler(new Request(`${ORIGIN}/login`, { method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" }, body: `token=${TOKENS.writer}x` }));
  seen.push(await failed.text(), JSON.stringify([...failed.headers]));
  const cookie = await login(w, TOKENS.writer);
  seen.push(cookie);
  const dash = await w.handler(new Request(`${ORIGIN}/`, { headers: { Cookie: cookie } }));
  seen.push(await dash.text());
  const summary = await w.handler(new Request(`${ORIGIN}/reviews/${ok.body.job_id}/summary.txt`, { headers: { Cookie: cookie } }));
  seen.push(await summary.text());
  seen.push(...w.logs);
  const tables = w.queue.db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  for (const t of tables) seen.push(JSON.stringify(w.queue.db.query(`SELECT * FROM "${t.name}"`).all()));
  const all = seen.join("\n");
  expect(all).toContain(ok.body.job_id); // the inspection reached real content
  expect(all).not.toContain(TOKENS.writer);
});

// case: PRV-006
test("browser login sets a hardened server-side session cookie that stops working after expiry", async () => {
  const w = await world(httpConfig({ session_ttl_s: 600 }));
  // Browsers send `Origin: null` on form posts from a `no-referrer` page, which the same-origin check refuses:
  // the login page must not ask for that, by header or by meta tag.
  const form = await w.handler(new Request(`${ORIGIN}/login`));
  expect(form.headers.get("referrer-policy")).not.toBe("no-referrer");
  expect(await form.text()).not.toMatch(/name="referrer" content="no-referrer"/);
  const res = await w.handler(new Request(`${ORIGIN}/login`, {
    method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" }, body: `token=${TOKENS.reader}`,
  }));
  expect(res.status).toBe(303);
  const set = res.headers.get("set-cookie")!;
  expect(set).toMatch(/^__Host-orb_session=[A-Za-z0-9_-]{40,};/);
  for (const attr of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/", "Max-Age=600"]) expect(set).toContain(attr);
  expect(set).not.toContain("Domain=");
  const cookie = set.split(";")[0]!;
  expect(cookie).not.toContain(TOKENS.reader);
  expect((await w.handler(new Request(`${ORIGIN}/`, { headers: { Cookie: cookie } }))).status).toBe(200);
  w.clock.now = new Date(w.clock.now.getTime() + 599_000);
  expect((await w.handler(new Request(`${ORIGIN}/`, { headers: { Cookie: cookie } }))).status).toBe(200);
  w.clock.now = new Date(w.clock.now.getTime() + 1_000);
  const expired = await w.handler(new Request(`${ORIGIN}/`, { headers: { Cookie: cookie } }));
  expect(expired.status).toBe(303);
  expect(expired.headers.get("location")).toBe("/login?m=expired");
  // A forged cookie value is just as unauthenticated.
  const forged = await w.handler(new Request(`${ORIGIN}/`, { headers: { Cookie: "__Host-orb_session=forged" } }));
  expect(forged.headers.get("location")).toBe("/login?m=expired");
});

// case: PRV-007
test("foreign-Origin cookie mutations and wrong-Host requests are refused without side effects", async () => {
  const w = await world();
  const cookie = await login(w, TOKENS.writer);
  const logout = await w.handler(new Request(`${ORIGIN}/logout`, { method: "POST", headers: { Cookie: cookie, Origin: "https://evil.example" } }));
  expect(logout.status).toBe(403);
  const noOrigin = await w.handler(new Request(`${ORIGIN}/logout`, { method: "POST", headers: { Cookie: cookie } }));
  expect(noOrigin.status).toBe(403);
  // The session survived both refused sign-outs.
  expect((await w.handler(new Request(`${ORIGIN}/`, { headers: { Cookie: cookie } }))).status).toBe(200);
  const foreignLogin = await w.handler(new Request(`${ORIGIN}/login`, { method: "POST", headers: { Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded" }, body: `token=${TOKENS.writer}` }));
  expect([foreignLogin.status, foreignLogin.headers.get("set-cookie")]).toEqual([403, null]);

  for (const host of ["https://evil.example", "https://review.example.test:8443", "http://127.0.0.1:8787"]) {
    expect((await w.handler(new Request(`${host}/`, { headers: { Cookie: cookie } }))).status).toBe(421);
    expect((await send(w, "POST", "/v1/reviews", { host, token: TOKENS.writer, body: submitBody(w) })).status).toBe(421);
    expect((await w.handler(new Request(`${host}/logout`, { method: "POST", headers: { Cookie: cookie, Origin: ORIGIN } }))).status).toBe(421);
  }
  expect(jobCount(w)).toBe(0);
  expect((await w.handler(new Request(`${ORIGIN}/`, { headers: { Cookie: cookie } }))).status).toBe(200);
  // The same-origin sign-out does end the session server-side: the old cookie is dead even if a client keeps it.
  const out = await w.handler(new Request(`${ORIGIN}/logout`, { method: "POST", headers: { Cookie: cookie, Origin: ORIGIN } }));
  expect(out.status).toBe(303);
  expect((await w.handler(new Request(`${ORIGIN}/`, { headers: { Cookie: cookie } }))).headers.get("location")).toBe("/login?m=expired");
});

// case: PRV-008
test("untrusted job titles and findings are shown as text on the dashboard and summary download", async () => {
  const w = await world();
  const title = `<script>alert("t")</script><img src=x onerror=alert(1)>`;
  const id = (await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w, { title }) })).body.job_id as string;
  completeJob(w, id, [finding(`<script>alert("f")</script>`)], `## Review\n\n<script>alert("s")</script>\n`);
  const cookie = await login(w, TOKENS.writer);
  const dash = await w.handler(new Request(`${ORIGIN}/`, { headers: { Cookie: cookie } }));
  const html = await dash.text();
  expect(html).toContain("&lt;script&gt;alert(");
  expect(html).not.toContain(`<script>alert(`);
  expect(html).not.toContain("<img src=x");
  // Any inline script that remains is the page's own, pinned by hash in the CSP.
  expect(dash.headers.get("content-security-policy")).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'/);
  const summary = await w.handler(new Request(`${ORIGIN}/reviews/${id}/summary.txt`, { headers: { Cookie: cookie } }));
  expect(summary.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(summary.headers.get("x-content-type-options")).toBe("nosniff");
  expect(summary.headers.get("content-security-policy")).toContain("sandbox");
});

// case: PRV-009
test("the listener defaults to loopback and refuses plaintext or public binding without explicit development mode", () => {
  const def = parseHttp("global.yml", { public_origin: "https://review.example.test" })!;
  expect([def.hostname, def.dev_insecure_http]).toEqual(["127.0.0.1", false]);
  expect(() => parseHttp("global.yml", {})).toThrow(/public_origin is required/);
  expect(() => parseHttp("global.yml", { public_origin: "http://review.example.test" })).toThrow(/https/);
  expect(() => parseHttp("global.yml", { listen: "0.0.0.0:8787", dev_insecure_http: true })).toThrow(/loopback/);
  const dev = parseHttp("global.yml", { dev_insecure_http: true })!;
  expect([dev.hostname, dev.public_origin]).toEqual(["127.0.0.1", "http://127.0.0.1:8787"]);
  expect(parseHttp("global.yml", undefined)).toBeNull();
});

// case: PRV-013
test("absent head, base outside the branch and non-permitted base_ref are refused and never replaced by a branch tip", async () => {
  const w = await world();
  const missing = await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w, { head_sha: "0".repeat(40) }) });
  expect([missing.status, missing.body.reason]).toEqual([422, "head_unavailable"]);
  // feat2 exists on origin but is not in main's history.
  const offBranch = await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w, { base_sha: w.feat2 }) });
  expect([offBranch.status, offBranch.body.reason]).toEqual([422, "base_not_in_base_ref"]);
  const notPermitted = await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w, { base_ref: "feat" }) });
  expect([notPermitted.status, notPermitted.body.reason]).toEqual([422, "base_ref_not_permitted"]);
  expect(jobCount(w)).toBe(0);
});

// case: PRV-014
test("resubmitting reuses completed results but starts a new attempt after failure", async () => {
  const w = await world();
  const done = (await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w) })).body;
  const bad = (await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w, { head_sha: w.feat2 }) })).body;
  completeJob(w, done.job_id);
  failJob(w, bad.job_id, "merge_base_missing");
  const again = await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w) });
  const againBad = await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w, { head_sha: w.feat2 }) });
  expect(again.body).toEqual({ job_id: done.job_id, state: "completed", created: false });
  expect(againBad.body).toMatchObject({ state: "queued", created: true });
  expect(againBad.body.job_id).not.toBe(bad.job_id);
  expect((await send(w, "GET", `/v1/reviews/${bad.job_id}`, { token: TOKENS.writer })).body).toMatchObject({ state: "failed", reason: "merge_base_missing" });
  expect(jobCount(w)).toBe(3);
  expect(w.queue.listByState("queued").map(job => job.id)).toEqual([againBad.body.job_id]);
});

// case: PRV-015
test("distinct heads keep independent results while the same head reuses its review across bases", async () => {
  const w = await world();
  const h1 = "1234567890abcdef1234567890abcdef1234567a";
  const h2 = "1234567890abcdef1234567890abcdef1234567b";
  const b1 = "fedcba0987654321fedcba0987654321fedcba01";
  const b2 = "fedcba0987654321fedcba0987654321fedcba02";
  const ids = [[h1, b1], [h2, b1], [h1, b2]].map(([head_sha, base_sha]) => {
    const r = w.queue.enqueuePrePr({ repo: REPO_A, head_sha: head_sha!, base_sha: base_sha!, base_ref: "main", title: null }, 20);
    if ("busy" in r) throw new Error("busy");
    return r.job.id;
  });
  expect(ids[2]).toBe(ids[0]);
  expect(ids[1]).not.toBe(ids[0]);
  completeJob(w, ids[0]!, [finding("First head result")]);
  completeJob(w, ids[1]!, [finding("Second head result")]);
  for (const [i, id] of ids.entries()) {
    const s = (await send(w, "GET", `/v1/reviews/${id}`, { token: TOKENS.reader })).body;
    expect(s.state).toBe("completed");
    expect(s.result.review.findings.map((f: { title: string }) => f.title)).toEqual([i === 1 ? "Second head result" : "First head result"]);
  }
});

// case: PRV-017
test("a completed result survives the janitor removing its worktree and run directory", async () => {
  const w = await world();
  const id = (await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w) })).body.job_id as string;
  completeJob(w, id, [finding("Kept finding")]);
  const before = (await send(w, "GET", `/v1/reviews/${id}`, { token: TOKENS.reader })).body;
  const run = runDir(w.cfg, id);
  await mkdir(join(run, "tree"), { recursive: true });
  const janitorCfg = { ...w.cfg, retention: { run_days: 1, work_size_cap_gb: 20 } };
  expect((await runJanitor(janitorCfg, { queue: w.queue, inflightJobIds: [], repos: w.repos })).removedTrees).toContain(id);
  expect(existsSync(join(run, "tree"))).toBe(false);
  const old = new Date("2026-01-01T00:00:00Z");
  await utimes(run, old, old);
  // Pre-PR results are never posted: compacted remains stay (R5). The API result is independent of the run dir.
  expect((await runJanitor(janitorCfg, { queue: w.queue, inflightJobIds: [], repos: w.repos })).prunedRuns).not.toContain(id);
  await rm(run, { recursive: true, force: true });
  const after = (await send(w, "GET", `/v1/reviews/${id}`, { token: TOKENS.reader })).body;
  expect(after).toEqual(before);
  expect(after.result.review.findings[0].title).toBe("Kept finding");
});


// case: PRV-020
test("a legacy done job without stored evidence reads as unavailable, never completed or failed", async () => {
  const w = await world();
  const id = (await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w) })).body.job_id as string;
  // The v8 migration's mapping for an old `posted` row (exercised directly in the store tests).
  w.queue.db.run("UPDATE jobs SET state = 'unavailable', reason = 'legacy-result-unavailable' WHERE id = ?", [id]);
  const s = (await send(w, "GET", `/v1/reviews/${id}`, { token: TOKENS.reader })).body;
  expect(s).toMatchObject({ state: "unavailable", reason: "legacy-result-unavailable", result: null });
  const listed = (await send(w, "GET", "/v1/reviews?state=unavailable", { token: TOKENS.reader })).body.reviews;
  expect(listed.map((r: { job_id: string }) => r.job_id)).toEqual([id]);
  const cookie = await login(w, TOKENS.reader);
  expect((await w.handler(new Request(`${ORIGIN}/reviews/${id}/summary.txt`, { headers: { Cookie: cookie } }))).status).toBe(404);
  const html = await (await w.handler(new Request(`${ORIGIN}/`, { headers: { Cookie: cookie } }))).text();
  expect(html).toContain("Legacy run: no stored validated result");
  // A row marked completed whose stored result is missing is reported unavailable, not as completed evidence.
  const id2 = (await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w, { head_sha: w.feat2 }) })).body.job_id as string;
  w.queue.db.run("UPDATE jobs SET state = 'completed' WHERE id = ?", [id2]);
  const s2 = (await send(w, "GET", `/v1/reviews/${id2}`, { token: TOKENS.reader })).body;
  expect(s2).toMatchObject({ state: "unavailable", reason: "result-unavailable", result: null });
});

// case: PRV-026
test("at the active-request limit new work is refused while resubmission, size limits and reads still behave", async () => {
  const w = await world(httpConfig({ max_active_pre_pr: 1, max_body_bytes: 1024 }));
  const first = await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w) });
  expect([first.status, first.body.created]).toEqual([202, true]);
  const fresh = await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w, { head_sha: w.feat2 }) });
  expect(fresh.status).toBe(429);
  expect(fresh.headers.get("retry-after")).toBe("60");
  const again = await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w) });
  expect([again.status, again.body]).toEqual([202, { job_id: first.body.job_id, state: "queued", created: false }]);
  const big = await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, raw: JSON.stringify(submitBody(w, { title: "x".repeat(2000) })) });
  expect(big.status).toBe(413);
  const read = await send(w, "GET", `/v1/reviews/${first.body.job_id}`, { token: TOKENS.reader });
  expect([read.status, read.body.state]).toEqual([200, "queued"]);
  expect(jobCount(w)).toBe(1);
});

// case: PRV-029
test("status reports the requested base and the resolved merge-base as full SHAs", async () => {
  const w = await world();
  // mainLater is ahead of base and does not contain feat: the comparison base is their merge-base, `base`.
  const id = (await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w, { base_sha: w.mainLater }) })).body.job_id as string;
  const job = w.queue.get(id)!;
  const prepared = await prepareJob({ cfg: w.cfg, repo: w.repos.get(REPO_A)!, checks: [], prePr: { id, repo: REPO_A, head_sha: job.head_sha, base_sha: job.base_sha!, base_ref: "main", title: null } });
  w.queue.setMergeBase(id, prepared.manifest.base_sha); // as the worker records it after preparation
  completeJob(w, id);
  const s = (await send(w, "GET", `/v1/reviews/${id}`, { token: TOKENS.reader })).body;
  expect(s).toMatchObject({ state: "completed", head_sha: w.feat, base_sha: w.mainLater, merge_base_sha: w.base });
  for (const sha of [s.head_sha, s.base_sha, s.merge_base_sha]) expect(sha).toMatch(/^[0-9a-f]{40}$/);
});

// case: PRV-030
test("submission input boundaries", async () => {
  const w = await world();
  const bad: Record<string, unknown>[] = [
    { head_sha: w.feat.toUpperCase() },
    { head_sha: w.feat.slice(0, 39) },
    { head_sha: `${w.feat}0` },
    { base_sha: w.base.slice(0, 39) },
    { title: "t".repeat(257) },
    { force: "true" },
    { force: 1 },
    { force: null },
    { clone_url: "https://evil.example/repo.git" },
    { pipeline: "/tmp/run.sh" },
    { base_ref: "main~1" },
  ];
  for (const over of bad) {
    const r = await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w, over) });
    expect(r.status, JSON.stringify(over).slice(0, 80)).toBe(400);
  }
  expect(jobCount(w)).toBe(0);
  const ok = await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w, { title: "t".repeat(256) }) });
  expect(ok.status).toBe(202);
  expect(w.queue.get(ok.body.job_id)?.title).toBe("t".repeat(256));
});

// case: PRV-032
test("ref resolution for an unreadable or unconfigured repository is non-disclosing and fetches nothing", async () => {
  const w = await world();
  const other = await send(w, "GET", `/v1/refs?repository=${REPO_B}&head_ref=feat&base_ref=main`, { token: TOKENS.reader });
  const unconfigured = await send(w, "GET", "/v1/refs?repository=acme/nowhere&head_ref=feat&base_ref=main", { token: TOKENS.reader });
  expect(other.status).toBe(404);
  expect([other.status, other.text]).toEqual([unconfigured.status, unconfigured.text]);
  expect(existsSync(mirrorDir(w.cfg, REPO_B))).toBe(false);
});

// case: PRV-033
test("ref resolution refuses revision expressions, options, URLs, paths and non-permitted bases before any git command", async () => {
  const w = await world();
  for (const head of ["main~1", "HEAD@{1}", "a..b", "--upload-pack=x", "refs/../x", "refs/heads/feat", "https://evil.example/r.git", "/tmp/repo", "feat:main", "-x"]) {
    const r = await send(w, "GET", `/v1/refs?${new URLSearchParams({ repository: REPO_A, head_ref: head, base_ref: "main" })}`, { token: TOKENS.reader });
    expect(r.status, head).toBe(400);
  }
  const base = await send(w, "GET", `/v1/refs?${new URLSearchParams({ repository: REPO_A, head_ref: "feat", base_ref: "feat2" })}`, { token: TOKENS.reader });
  expect([base.status, base.body.reason]).toEqual([422, "base_ref_not_permitted"]);
  expect(existsSync(mirrorDir(w.cfg, REPO_A))).toBe(false);
  // The allowed form does reach git.
  const ok = await send(w, "GET", `/v1/refs?repository=${REPO_A}&head_ref=feat&base_ref=main`, { token: TOKENS.reader });
  expect(ok.body).toMatchObject({ repository: REPO_A, head_sha: w.feat, base_sha: w.mainLater, base_ref: "main" });
});

// case: MRA-001
// case: MRA-002
// case: MRA-003
test("a pre-PR submit records the identity name and a duplicate keeps the original requester", async () => {
  const w = await world();
  const created = await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w) });
  expect(created.status).toBe(202);
  const id = created.body.job_id as string;
  expect(w.queue.get(id)?.requested_by).toBe("writer");

  const status = await send(w, "GET", `/v1/reviews/${id}`, { token: TOKENS.reader });
  expect(status.body.requested_by).toBe("writer");
  const list = await send(w, "GET", "/v1/reviews", { token: TOKENS.reader });
  expect(list.body.reviews).toEqual([expect.objectContaining({ job_id: id, requested_by: "writer" })]);

  const cookie = await login(w, TOKENS.reader);
  const html = await (await w.handler(new Request(`${ORIGIN}/`, { headers: { Cookie: cookie } }))).text();
  expect(html).toContain('<span class="by">writer</span>');

  const again = await send(w, "POST", "/v1/reviews", { token: TOKENS.sam, body: submitBody(w) });
  expect(again.body).toEqual({ job_id: id, state: "queued", created: false });
  expect(w.queue.get(id)?.requested_by).toBe("writer");
  expect((await send(w, "GET", `/v1/reviews/${id}`, { token: TOKENS.sam })).body.requested_by).toBe("writer");
});

// case: MRA-004
test("a pull-request job has a null requester on status, list and the dashboard", async () => {
  const w = await world();
  const { job } = w.queue.enqueue({ repo: REPO_A, pr: 9, head_sha: w.feat, base_sha: w.base, base_ref: "main", title: "A PR" });
  expect(job.requested_by).toBeNull();
  const status = await send(w, "GET", `/v1/reviews/${job.id}`, { token: TOKENS.writer });
  expect(status.body.requested_by).toBeNull();
  const list = await send(w, "GET", "/v1/reviews", { token: TOKENS.writer });
  expect(list.body.reviews).toEqual([expect.objectContaining({ job_id: job.id, requested_by: null })]);
  const cookie = await login(w, TOKENS.writer);
  const html = await (await w.handler(new Request(`${ORIGIN}/`, { headers: { Cookie: cookie } }))).text();
  expect(html).toContain('<span class="by">—</span>');
});

// case: MRA-005
test("an identity cannot learn who requested a job outside its repositories", async () => {
  const w = await world();
  const id = (await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w) })).body.job_id as string;
  const hidden = await send(w, "GET", `/v1/reviews/${id}`, { token: TOKENS.bravo });
  const missing = await send(w, "GET", "/v1/reviews/no-such-job", { token: TOKENS.bravo });
  expect([hidden.status, hidden.text]).toEqual([missing.status, missing.text]);
  expect(hidden.text).not.toContain("writer");
  expect(hidden.body).toEqual({ error: "not_found" });
  const list = await send(w, "GET", "/v1/reviews", { token: TOKENS.bravo });
  expect(list.body.reviews).toEqual([]);
});

// case: MRA-012
test("the dashboard shows an escaped requester and a dash when none is stored", async () => {
  const w = await world();
  const dirty = "<img src=x onerror=alert(1)>";
  const pre = w.queue.enqueuePrePr({ repo: REPO_A, head_sha: w.feat, base_sha: w.base, base_ref: "main", title: "Topic", requested_by: dirty }, 20);
  if ("busy" in pre) throw new Error("busy");
  w.queue.enqueue({ repo: REPO_A, pr: 4, head_sha: w.feat2, base_sha: w.base, base_ref: "main", title: "PR" });
  const cookie = await login(w, TOKENS.writer);
  const html = await (await w.handler(new Request(`${ORIGIN}/`, { headers: { Cookie: cookie } }))).text();
  expect(html).toContain('<span class="by">&lt;img src=x onerror=alert(1)&gt;</span>');
  expect(html).not.toContain("<img src=x");
  expect(html).toContain('<span class="by">—</span>');
});

test("GET /v1/me returns identity, readable repositories with submit and base refs, and the dashboard URL", async () => {
  const w = await world();
  const writer = await send(w, "GET", "/v1/me", { token: TOKENS.writer });
  expect(writer.status).toBe(200);
  expect(writer.body).toEqual({
    identity: "writer",
    repositories: [{ repository: REPO_A, can_submit: true, base_refs: ["main"] }],
    dashboard_url: `${ORIGIN}/`,
  });
  const reader = await send(w, "GET", "/v1/me", { token: TOKENS.reader });
  expect(reader.body).toEqual({
    identity: "reader",
    repositories: [{ repository: REPO_A, can_submit: false, base_refs: ["main"] }],
    dashboard_url: `${ORIGIN}/`,
  });
  const bravo = await send(w, "GET", "/v1/me", { token: TOKENS.bravo });
  expect(bravo.body.repositories).toEqual([{ repository: REPO_B, can_submit: true, base_refs: ["main"] }]);
  expect(JSON.stringify(bravo.body)).not.toContain(REPO_A);
  const none = await send(w, "GET", "/v1/me", { token: TOKENS.submitOnly });
  expect(none.body.repositories).toEqual([]);
  expect((await send(w, "GET", "/v1/me?x=1", { token: TOKENS.writer })).status).toBe(400);
  expect((await send(w, "GET", "/v1/me")).status).toBe(401);
});

test("GET /v1/me honors a path prefix on public_origin for the dashboard URL", async () => {
  const w = await world(httpConfig({ public_origin: "https://review.example.test/flux" }));
  const me = await send(w, "GET", "/v1/me", { token: TOKENS.writer });
  expect(me.status).toBe(200);
  expect(me.body.dashboard_url).toBe("https://review.example.test/flux/");
});

// case: PCO-001
// case: PCO-005
// case: PCO-007
test("read-scoped status and list expose retained provider costs without provider calls", async () => {
  const w = await world();
  const { job } = w.queue.enqueue({ repo: REPO_A, pr: 71, head_sha: w.feat, base_ref: "main" });
  w.queue.claimNext();
  const run = join(w.cfg.work_dir, "runs", job.id);
  await mkdir(run, { recursive: true });
  const turns = [
    { provider: "deepinfra-flux", model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", usage: { input: 1000, output: 100, estimated_cost: 0.07, cost: { total: 0.07 } } },
    { provider: "openrouter-flux", model: "z-ai/glm-5.3-flash", usage: { input: 1000000, output: 100000, cost: { total: 0.112 } } },
    { provider: "anthropic-credits", model: "claude-sonnet-5-5", usage: { input: 1000000, output: 100000, cost: { total: 3 } } },
    { provider: "claude-code", model: "claude-opus-5-5", usage: { input: 10000, output: 1000, cost: { total: 0.06 } } },
    { provider: "opencode-go", model: "glm-5.3-flash", fallbackTo: "openrouter-flux/z-ai/glm-5.3-flash" },
  ];
  await writeFile(join(run, "review.j1.a1.jsonl"), turns.map(message => JSON.stringify({ type: "message_end", message: { role: "assistant", ...message } })).join("\n") + "\n");
  await writeFile(join(run, "route.json"), JSON.stringify({ job_attempt: 1, stats: { cost_usd: 1.25, input_tokens: 50, output_tokens: 10 } }));
  w.queue.recordRunUsage(job.id, 1, await collectRunCost(run));
  w.queue.transition(job.id, "failed", "error");
  const status = await send(w, "GET", `/v1/reviews/${job.id}`, { token: TOKENS.reader });
  expect(status.status).toBe(200);
  expect(status.body.costs.ds.cost_usd).toBeCloseTo(0.07);
  expect(status.body.costs.glm.cost_usd).toBeCloseTo(0.112);
  expect(status.body.costs.ant.cost_usd).toBeCloseTo(3);
  expect(status.body.costs.ant.subscription_tokens).toBe(11000);
  expect(status.body.costs.anthropic_subscription_used).toBe(true);
  expect(status.body.costs.opencode_go).toMatchObject({ calls: 1, fallbacks: 1 });
  expect(status.body.costs.other.cost_usd).toBeCloseTo(1.25);
  const list = await send(w, "GET", "/v1/reviews", { token: TOKENS.reader });
  expect(list.body.reviews.find((row: { job_id: string }) => row.job_id === job.id).costs).toEqual(status.body.costs);
  const hidden = await send(w, "GET", `/v1/reviews/${job.id}`, { token: TOKENS.bravo });
  expect(hidden.status).toBe(404);
  expect(hidden.body.costs).toBeUndefined();
});
