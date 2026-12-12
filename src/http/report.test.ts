import { afterEach, expect, test } from "bun:test";
import { findingId } from "../post/render.ts";
import { completeJob, failJob, finding, httpConfig, makeWorld, REPO_A, TOKENS, type World } from "./world.test-helpers.ts";

const ORIGIN = "https://review.example.test";
const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});
async function world(): Promise<World> {
  const w = await makeWorld(httpConfig());
  worlds.push(w);
  return w;
}

type Call = { status: number; body: Record<string, unknown> | undefined; headers: Headers; text: string };
async function send(w: World, method: string, path: string, opts: { token?: string; body?: unknown } = {}): Promise<Call> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await w.handler(new Request(`${ORIGIN}${path}`, {
    method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  }));
  const text = await res.text();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  return { status: res.status, body: parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : undefined, headers: res.headers, text };
}
function jobIdOf(call: Call): string {
  const id = call.body?.job_id;
  if (typeof id !== "string") throw new Error("missing job_id");
  return id;
}

const submitBody = (w: World, over: Record<string, unknown> = {}) => ({ repository: REPO_A, head_sha: w.feat, base_sha: w.base, base_ref: "main", ...over });

async function login(w: World, token: string): Promise<string> {
  const res = await w.handler(new Request(`${ORIGIN}/login`, {
    method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }).toString(),
  }));
  expect(res.status).toBe(303);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

async function page(w: World, cookie: string, path: string): Promise<{ status: number; location: string | null; text: string; headers: Headers }> {
  const res = await w.handler(new Request(`${ORIGIN}${path}`, { headers: { Cookie: cookie } }));
  return { status: res.status, location: res.headers.get("location"), text: await res.text(), headers: res.headers };
}

const mixed = [
  finding("P1 leak", { priority: "P1", file: "stores/landers.ts", line: 103, category: "correctness" }),
  finding("P2 race", { priority: "P2", file: "hooks/useX.ts", line: 12 }),
  finding("P3 typo", { priority: "P3", file: "css/app.css", line: 4 }),
];

// case: RRT-001
test("only people who can see the repository can open its review report", async () => {
  const w = await world();
  const id = jobIdOf(await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w) }));
  completeJob(w, id, mixed);

  const signedOut = await w.handler(new Request(`${ORIGIN}/reviews/${id}`));
  expect(signedOut.status).toBe(303);
  expect(signedOut.headers.get("location")).toBe("/login");

  const sam = await login(w, TOKENS.bravo);
  const hidden = await page(w, sam, `/reviews/${id}`);
  const missing = await page(w, sam, "/reviews/no-such-job");
  expect([hidden.status, hidden.text]).toEqual([missing.status, missing.text]);
  expect(hidden.status).toBe(404);
  expect(hidden.text).not.toContain("P1 leak");

  const alex = await login(w, TOKENS.writer);
  const report = await page(w, alex, `/reviews/${id}`);
  expect(report.status).toBe(200);
  expect(report.text).toContain("P1 leak");
  expect(report.text).toContain('id="theme"');
  expect(report.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(report.headers.get("content-security-policy")).toContain("script-src");
});

// case: RRT-002
test("a review report still opens from the stored result after run files are gone", async () => {
  const w = await world();
  const id = jobIdOf(await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w) }));
  completeJob(w, id, mixed);
  const cookie = await login(w, TOKENS.writer);
  const report = await page(w, cookie, `/reviews/${encodeURIComponent(id)}`);
  expect(report.status).toBe(200);
  expect(report.text).toContain("P1 leak");
  expect(report.text).toContain("P3 typo");
});

// case: RRT-003
// case: RRT-010
// case: RRT-011
// case: RRT-016
test("the report lists needs-attention apart from minor, with matching ids and counts", async () => {
  const w = await world();
  const id = jobIdOf(await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w) }));
  completeJob(w, id, mixed);
  const api = await send(w, "GET", `/v1/reviews/${id}`, { token: TOKENS.writer });
  expect(api.status).toBe(200);
  expect(api.body).toMatchObject({
    result: {
      report: {
        url: `${ORIGIN}/reviews/${id}`,
        counts: { P0: 0, P1: 1, P2: 1, P3: 1 },
        needs_attention: [
          { id: findingId(1), title: "P1 leak", file: "stores/landers.ts", line: 103, minor: false },
          { id: findingId(2), title: "P2 race", minor: false },
        ],
        findings: [
          { id: findingId(1), minor: false },
          { id: findingId(2), minor: false },
          { id: findingId(3), title: "P3 typo", minor: true },
        ],
      },
    },
  });

  const cookie = await login(w, TOKENS.writer);
  const html = (await page(w, cookie, `/reviews/${id}`)).text;
  expect(html).toContain("Needs attention");
  expect(html).toContain("Minor · P3");
  expect(html).toContain(findingId(1));
  expect(html).toContain("P1 leak");
  expect(html).toContain("stores/landers.ts");
  expect(html).toContain(":103");
  const needs = html.slice(html.indexOf("Needs attention"), html.indexOf("Minor · P3"));
  expect(needs).toContain("P1 leak");
  expect(needs).not.toContain("P3 typo");
  expect(html).toMatch(/1 P1/);
  expect(html).toMatch(/1 P2/);
});

// case: RRT-008
// case: RRT-009
test("incomplete and failed reviews have no report link and no report page", async () => {
  const w = await world();
  const queued = jobIdOf(await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w) }));
  const failed = jobIdOf(await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w, { head_sha: w.feat2 }) }));
  failJob(w, failed, "merge_base_missing");

  const q = await send(w, "GET", `/v1/reviews/${queued}`, { token: TOKENS.writer });
  expect(q.body).toMatchObject({ state: "queued", result: null });

  const f = await send(w, "GET", `/v1/reviews/${failed}`, { token: TOKENS.writer });
  expect(f.body).toMatchObject({ state: "failed", result: null });

  const cookie = await login(w, TOKENS.writer);
  const qPage = await page(w, cookie, `/reviews/${queued}`);
  const fPage = await page(w, cookie, `/reviews/${failed}`);
  const missing = await page(w, cookie, "/reviews/no-such-job");
  expect([qPage.status, qPage.text]).toEqual([missing.status, missing.text]);
  expect([fPage.status, fPage.text]).toEqual([missing.status, missing.text]);
  expect(qPage.status).toBe(404);

  completeJob(w, queued, mixed);
  const ok = await send(w, "GET", `/v1/reviews/${queued}`, { token: TOKENS.writer });
  expect(ok.body).toMatchObject({ result: { report: { url: `${ORIGIN}/reviews/${queued}` } } });
  expect((await page(w, cookie, `/reviews/${queued}`)).status).toBe(200);
});

// case: RRT-012
// case: RRT-018
test("a review with no findings still has a report page", async () => {
  const w = await world();
  const id = jobIdOf(await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w) }));
  completeJob(w, id, []);
  const api = await send(w, "GET", `/v1/reviews/${id}`, { token: TOKENS.writer });
  expect(api.body).toMatchObject({ result: { report: { counts: { P0: 0, P1: 0, P2: 0, P3: 0 }, findings: [] } } });
  const cookie = await login(w, TOKENS.writer);
  const html = (await page(w, cookie, `/reviews/${id}`)).text;
  expect(html).toContain("No findings.");
  expect(html).not.toContain("Every finding in this review is minor");
  expect(html).not.toContain("P1 leak");
});

// case: RRT-005
test("a review of only minor findings has a report but no needs-attention section", async () => {
  const w = await world();
  const id = jobIdOf(await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w) }));
  completeJob(w, id, [finding("P3 typo", { priority: "P3" })]);
  const api = await send(w, "GET", `/v1/reviews/${id}`, { token: TOKENS.writer });
  expect(api.body).toMatchObject({ result: { report: { counts: { P0: 0, P1: 0, P2: 0, P3: 1 }, needs_attention: [] } } });
  const cookie = await login(w, TOKENS.writer);
  const html = (await page(w, cookie, `/reviews/${id}`)).text;
  expect(html).toContain("Nothing needs attention.");
  expect(html).not.toContain("Needs attention");
});

// case: RRT-013
test("a large review still groups needs-attention above minor", async () => {
  const w = await world();
  const id = jobIdOf(await send(w, "POST", "/v1/reviews", { token: TOKENS.writer, body: submitBody(w) }));
  const findings = [
    ...Array.from({ length: 2 }, (_, i) => finding(`P0 ${i}`, { priority: "P0" })),
    ...Array.from({ length: 8 }, (_, i) => finding(`P1 ${i}`, { priority: "P1" })),
    ...Array.from({ length: 21 }, (_, i) => finding(`P2 ${i}`, { priority: "P2" })),
    ...Array.from({ length: 5 }, (_, i) => finding(`P3 ${i}`, { priority: "P3" })),
  ];
  completeJob(w, id, findings);
  const api = await send(w, "GET", `/v1/reviews/${id}`, { token: TOKENS.writer });
  expect(api.body).toMatchObject({ result: { report: { counts: { P0: 2, P1: 8, P2: 21, P3: 5 } } } });
  const cookie = await login(w, TOKENS.writer);
  const html = (await page(w, cookie, `/reviews/${id}`)).text;
  const needsAt = html.indexOf("Needs attention");
  const minorAt = html.indexOf("Minor · P3");
  expect(needsAt).toBeGreaterThan(0);
  expect(minorAt).toBeGreaterThan(needsAt);
  expect(html.slice(needsAt, minorAt)).not.toContain("P3 0");
});
