import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectRunCost } from "../metrics/run-cost.ts";
import type { ProviderCostSummary } from "../metrics/provider-costs.ts";
import { QueueStore } from "../queue/store.ts";
import { dashboardJobs, laneFailureLabel, laneFailureSummary, renderHtml, renderText } from "./index.ts";
import type { DashboardJob } from "./index.ts";

test("reopened store preserves stage start across progress", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flux-dashboard-")); const path = join(dir, "state.db");
  try {
    const initial = new QueueStore(path, 1); const job = initial.enqueue({ repo: "owner/repo", pr: 2, head_sha: "abcdef123456", base_ref: "main" }).job; initial.close();
    let now = new Date("2026-01-01T00:00:00Z"); const store = new QueueStore(path, 1, () => now);
    try {
      expect(store.get(job.id)?.state).toBe("queued");
      store.claimNext(); store.setStage(job.id, "finders", "1/2"); now = new Date("2026-01-01T00:01:00Z"); store.setStage(job.id, "finders", "2/2");
      let row = (await dashboardJobs(store, dir))[0]!; expect(row.stage_started_at).toBe("2026-01-01T00:00:00.000Z"); expect(row.stage_detail).toBe("2/2");
      store.setStage(job.id, "verify"); row = (await dashboardJobs(store, dir))[0]!; expect(row.stage_started_at).toBe(now.toISOString()); expect(row.stage_detail).toBeNull();
      store.transition(job.id, "failed", "<unsafe>"); const jobs = await dashboardJobs(store, dir); expect(renderHtml(jobs, viewer)).toContain("&lt;unsafe&gt;"); expect(renderText(jobs)).toContain("failed"); expect(renderHtml(jobs, viewer)).toContain('content="15"');
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("dashboard rows expose failed and completed lane families from durable lane runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flux-dashboard-lanes-")); const store = new QueueStore(join(dir, "state.db"), 1);
  try {
    const created = store.enqueue({ repo: "owner/repo", pr: 4, head_sha: "abcdef123456", base_ref: "main" }).job;
    store.upsertLaneRun({ job_id: created.id, lane_id: "ds-1", lane: "correctness", model: "deepinfra-flux/deepseek-ai/DeepSeek-V4.1-Flash-1017", status: "failed:402 You need positive balance", latency_ms: null, input_tokens: null, output_tokens: null, cache_tokens: null, cost_usd: null, raw_findings: "0" });
    store.upsertLaneRun({ job_id: created.id, lane_id: "glm-1", lane: "security", model: "openrouter-flux/z-ai/glm-5.3-flash", status: "completed", latency_ms: null, input_tokens: null, output_tokens: null, cache_tokens: null, cost_usd: null, raw_findings: "0" });
    const row = (await dashboardJobs(store, dir))[0]!;
    expect(row.families_run).toEqual(["ds", "glm"]);
    expect(row.families_answered).toEqual(["glm"]);
    expect(row.lane_failures).toEqual([{ lane_id: "ds-1", family: "ds", reason: "402 You need positive balance", model: "deepinfra-flux/deepseek-ai/DeepSeek-V4.1-Flash-1017" }]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("run cost counts billed OpenRouter, Anthropic credits and triage; Claude OAuth is subscription", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flux-dashboard-"));
  try {
    const store = new QueueStore(join(dir, "state.db"), 1);
    try {
      const job = store.enqueue({ repo: "owner/repo", pr: 3, head_sha: "abcdef123456", base_ref: "main" }).job;
      const run = join(dir, "runs", job.id); mkdirSync(join(run, "verify"), { recursive: true });
      const end = (role: string, provider: string, total: number) => JSON.stringify({ type: "message_end", message: { role, provider, usage: { cost: { total } } } });
      writeFileSync(join(run, "verify", "a.jsonl"), [end("assistant", "openrouter-flux", 0.25), end("assistant", "claude-code", 1), end("user", "claude-code", 9), "not json"].join("\n"));
      writeFileSync(join(run, "orchestrator.jsonl"), [end("assistant", "anthropic-credits", 0.5), end("assistant", "openai-codex", 7), end("assistant", "google-antigravity", 3)].join("\n"));
      writeFileSync(join(run, "triage.json"), JSON.stringify({ shape: "focused", cost_usd: 0.01 }));
      const row = (await dashboardJobs(store, dir))[0]!;
      expect(row.cost_usd).toBeCloseTo(0.76, 10);
      expect(row.subscription_cost_usd).toBeCloseTo(11, 10);
      const other = store.enqueue({ repo: "owner/repo", pr: 4, head_sha: "123456abcdef", base_ref: "main" }).job;
      expect((await dashboardJobs(store, dir)).find(j => j.id === other.id)!.cost_usd).toBeNull();
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const now = new Date("2026-10-21T12:00:00Z");
const viewer = { name: "reader", repositories: ["owner/repo"] };
const job = (overrides: Partial<DashboardJob> = {}): DashboardJob => ({
  id: "job", kind: "pull_request", repo: "owner/repo", pr: 1, head_sha: "abcdef123456", base_sha: null, merge_base_sha: null, state: "reviewing", reason: null,
  created_at: "2026-10-21T11:00:00Z", updated_at: "2026-10-21T11:59:00Z", started_at: "2026-10-21T11:55:00Z",
  stage: "finders", stage_detail: "finders 1/2", stage_started_at: "2026-10-21T11:59:00Z",
  review_id: null, publication: "none", has_result: false, title: "A review", shape: "focused", timings: { triage: 3000 }, started: "2026-10-21T11:55:00Z", lanes: [], lane_failures: [], families_run: [], ...overrides,
});

test("pipeline exposes current progress, elapsed duration and skipped stages", () => {
  const html = renderHtml([job()], viewer, now);
  const steps = [...html.matchAll(/<li class="step step--([^"]+)"([^>]+)>[\s\S]*?<span class="step__name">([^<]+)<\/span><span class="step__dur">([^<]*)<\/span><\/li>/g)];
  expect(steps.map(s => [s[3], s[1], s[4]])).toEqual([
    ["triage", "done", "3s"], ["route", "skipped", "—"], ["compress", "skipped", "—"],
    ["relmap", "skipped", "—"], ["static", "skipped", "—"], ["finders", "current", "1m 00s"],
    ["consolidate", "pending", ""], ["verify", "pending", ""], ["merge", "pending", ""],
    ["orchestrate", "pending", ""], ["post", "pending", ""],
  ]);
  expect(steps[5]![2]).toContain('aria-current="step"');
  expect(html).toContain('style="width:50%"');
});

test("queue order is global FIFO and untriaged preparation has no current stage", () => {
  const html = renderHtml([job({id:"new",state:"queued",pr:2}), job({id:"old",state:"queued",pr:3,created_at:"2026-10-21T10:00:00Z"}), job({state:"preparing",stage:null,stage_detail:null,shape:"—"})], viewer, now);
  const queue = html.split('<ol class="list">')[1]!.split("</ol>")[0]!;
  expect(queue.indexOf(">#3</a>")).toBeLessThan(queue.indexOf(">#2</a>"));
  expect(html).not.toContain('aria-current="step"');
  expect(html).toContain("shape pending");
});

test("UTC today counts include all terminal jobs while recent is bounded", () => {
  const jobs = Array.from({length:24}, (_,i)=>job({id:String(i),state:"completed",has_result:true,publication:"posted",review_id:i+1}));
  jobs.push(job({id:"failed",state:"failed"}), job({id:"yesterday",state:"failed",updated_at:"2026-10-20T23:59:59-00:00"}));
  const html = renderHtml(jobs,viewer,now);
  expect(html.match(/stat--completed[^>]*><span class="stat__n">(\d+)/)?.[1]).toBe("24");
  expect(html.match(/stat--failed[^>]*><span class="stat__n">(\d+)/)?.[1]).toBe("1");
  expect([...html.matchAll(/class="row row--(?:completed|failed|skipped)"/g)]).toHaveLength(20);
});

test("completed rows with a stored result link to the report page", () => {
  const html = renderHtml([job({id:"abc",state:"completed",has_result:true})],viewer,now);
  expect(html).toContain('/reviews/abc');
  expect(html).toContain(">Report<");
  expect(html).not.toContain("/summary.txt");
});
test("recent rows render icon-only result glyphs and 1/2/3-bar shape glyphs with accessible labels", () => {
  const html = renderHtml([
    job({ id: "c", state: "completed", has_result: true, shape: "full", updated_at: "2026-10-21T11:58:00Z" }),
    job({ id: "f", state: "failed", reason: "boom", shape: "focused", updated_at: "2026-10-21T11:57:00Z" }),
    job({ id: "s", state: "skipped", reason: "skip", shape: "compact", updated_at: "2026-10-21T11:56:00Z" }),
    job({ id: "u", state: "completed", has_result: false, shape: "skip", updated_at: "2026-10-21T11:55:00Z" }),
    job({ id: "l", state: "unavailable", reason: "legacy-result-unavailable", shape: "—", updated_at: "2026-10-21T11:54:00Z" }),
  ], viewer, now);
  expect(html).toContain('<span class="res res--completed" title="completed" aria-label="completed"><span aria-hidden="true">✓</span></span>');
  expect(html).toContain('<span class="res res--failed" title="failed" aria-label="failed"><span aria-hidden="true">✕</span></span>');
  expect(html).toContain('<span class="res res--skipped" title="skipped" aria-label="skipped"><span aria-hidden="true">–</span></span>');
  expect(html).toContain('<span class="res res--unavailable" title="unavailable" aria-label="unavailable"><span aria-hidden="true">·</span></span>');
  expect(html).toContain('<span class="res res--legacy" title="legacy" aria-label="legacy"><span aria-hidden="true">◦</span></span>');
  expect(html).toContain('<span class="shape shape--full shape--3" title="full" aria-label="full"><span class="shape__pips" aria-hidden="true"><i></i><i></i><i></i></span></span>');
  expect(html).toContain('<span class="shape shape--focused shape--2" title="focused" aria-label="focused"><span class="shape__pips" aria-hidden="true"><i></i><i></i><i></i></span></span>');
  expect(html).toContain('<span class="shape shape--compact shape--1" title="compact" aria-label="compact"><span class="shape__pips" aria-hidden="true"><i></i><i></i><i></i></span></span>');
  expect(html).toContain('<span class="shape shape--skip shape--1" title="skip" aria-label="skip"><span class="shape__pips" aria-hidden="true"><i></i><i></i><i></i></span></span>');
  expect(html).toContain('<span class="shape shape--none" title="—" aria-label="—"><span aria-hidden="true">—</span></span>');
  expect(html).not.toMatch(/class="row__res">[^<]*completed/);
  expect(html).not.toMatch(/class="row__shape">[\s\S]*?(?:full|focused|compact|skip)<\/span>/);
});

// case: PRV-008
test("empty sections remain visible and unsafe text cannot become HTML", () => {
  const empty = renderHtml([],viewer,now);
  expect([...empty.matchAll(/class="empty"/g)]).toHaveLength(3);
  expect([...empty.matchAll(/class="count">0</g)]).toHaveLength(3);
  const html = renderHtml([job({state:"failed",title:'<img src=x onerror="bad">',reason:"<script>bad</script>",lanes:["<unsafe>"]})],viewer,now);
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<unsafe>");
  expect(html).toContain("&lt;script&gt;bad&lt;/script&gt;");
});

// case: MRA-002
// case: MRA-004
// case: MRA-012
test("the dashboard shows an escaped requester or a dash when none is stored", () => {
  const html = renderHtml([
    job({ id: "pre", kind: "pre_pr", pr: null, requested_by: '<img src=x onerror="bad">', state: "reviewing" }),
    job({ id: "pr", kind: "pull_request", pr: 8, requested_by: null, state: "queued" }),
    job({ id: "done", kind: "pre_pr", pr: null, requested_by: "writer", state: "completed", has_result: true }),
  ], viewer, now);
  expect(html).toContain('<span class="by">&lt;img src=x onerror=&quot;bad&quot;&gt;</span>');
  expect(html).not.toContain("<img src=x");
  expect(html).toContain('<span class="by">—</span>');
  expect(html).toMatch(/class="job__user"><span class="job__user-l">User<\/span><span class="by">&lt;img/);
  expect(html).toMatch(/class="qrow__user"><span class="qrow__user-l">User<\/span><span class="by">—<\/span>/);
  expect(html).toMatch(/class="row__user"><span class="row__user-l">User<\/span><span class="by">writer<\/span>/);
  expect(html).not.toMatch(/class="row__line">(?:(?!<\/div>)[\s\S])*<span class="by">writer<\/span>/);
});
test("DeepSeek lane failures show the outage banner, degraded row and text status", () => {
  const failed = (id: string, updated_at: string): DashboardJob => job({
    id, state: "completed", has_result: true, updated_at, lanes: ["correctness", "tests"], lanes_ran: 9,
    families_run: ["ds"], lane_failures: [{ lane_id: "lane-1", family: "ds", reason: "402 You need positive balance to do inference" }],
  });
  const jobs = [failed("older", "2026-11-11T14:19:00Z"), failed("newer", "2026-11-11T15:19:00Z")];
  const html = renderHtml(jobs, viewer, new Date("2026-11-12T12:00:00Z"));
  expect(html).toContain('<div class="notice notice--err" role="alert">DeepSeek finder lanes are failing. 2 recent reviews finished without DeepSeek since 11 Nov 14:19 UTC. Latest error: 402 You need positive balance to do inference. Reviews still complete with the other models, so coverage is reduced.</div>');
  expect(html).toContain('class="chip chip--err" title="Failed lanes: DeepSeek: 1 × 402 credits">degraded</span>');
  expect(html).toContain("Reduced coverage: 1 of 9 finder lanes failed (DeepSeek: 402 You need positive balance to do inference)");
  const text = renderText(jobs, new Date("2026-11-12T12:00:00Z"));
  expect(text).toContain("DEGRADED DeepSeek finder lanes are failing. 2 recent reviews finished without DeepSeek since 11 Nov 14:19 UTC.");
  expect(text).toContain("Reduced coverage: 1 of 9 finder lanes failed (DeepSeek: 402 You need positive balance to do inference)");
});

test("a newer clean run clears the family outage banner", () => {
  const failure = job({ id: "failed", state: "completed", has_result: true, updated_at: "2026-11-11T14:19:00Z", families_run: ["ds"], lane_failures: [{ lane_id: "lane-1", family: "ds", reason: "402 unavailable" }] });
  const clean = job({ id: "clean", state: "completed", has_result: true, updated_at: "2026-11-11T15:19:00Z", families_run: ["ds"], lane_failures: [] });
  expect(renderHtml([failure, clean], viewer, new Date("2026-11-12T12:00:00Z"))).not.toContain("finder lanes are failing");
});

test("no lane failures produce no degradation notice", () => {
  const html = renderHtml([job({ id: "clean", state: "completed", has_result: true, families_run: ["ds"], lane_failures: [] })], viewer, now);
  expect(html).not.toContain('<div class="notice notice--err" role="alert">');
  expect(renderText([job({ state: "completed", has_result: true, families_run: ["ds"], lane_failures: [] })], now)).not.toContain("DEGRADED");
});

test("one failed lane of a family that still answered elsewhere shows only the row note, not the outage banner", () => {
  const partial = job({ id: "partial", state: "completed", has_result: true, updated_at: "2026-11-11T14:19:00Z", lanes_ran: 24, families_run: ["ds", "glm"], families_answered: ["ds", "glm"], lane_failures: [{ lane_id: "ds-2", family: "ds", reason: "402 unavailable" }] });
  const html = renderHtml([partial], viewer, new Date("2026-11-12T12:00:00Z"));
  expect(html).not.toContain("finder lanes are failing");
  expect(html).toContain("Reduced coverage: 1 of 24 finder lanes failed (DeepSeek: 402 unavailable)");
  expect(renderText([partial], new Date("2026-11-12T12:00:00Z"))).not.toContain("DEGRADED");
});

test("output-cap failures never raise the outage banner, even when every lane of the family hit the cap", () => {
  const capped = job({ id: "capped", state: "completed", has_result: true, updated_at: "2026-11-11T14:19:00Z", families_run: ["ds"], families_answered: [], lane_failures: [{ lane_id: "ds-1", family: "ds", reason: "output cap reached (49152 tokens) without an answer" }] });
  expect(renderHtml([capped], viewer, new Date("2026-11-12T12:00:00Z"))).not.toContain("finder lanes are failing");
});

test("a family with no answering lane reports its provider error, not an output-cap failure", () => {
  const missing = job({ id: "missing", state: "completed", has_result: true, updated_at: "2026-11-11T14:19:00Z", families_run: ["ds"], families_answered: [], lane_failures: [
    { lane_id: "ds-1", family: "ds", reason: "output cap reached (49152 tokens) without an answer" },
    { lane_id: "ds-2", family: "ds", reason: "429 rate limited" },
  ] });
  expect(renderHtml([missing], viewer, new Date("2026-11-12T12:00:00Z"))).toContain("DeepSeek finder lanes are failing. 1 recent reviews finished without DeepSeek since 11 Nov 14:19 UTC. Latest error: 429 rate limited.");
});

test("lane failure reasons are HTML escaped in outage notices", () => {
  const html = renderHtml([job({ id: "unsafe", state: "completed", has_result: true, updated_at: "2026-11-11T14:19:00Z", families_run: ["ds"], lane_failures: [{ lane_id: "lane-1", family: "ds", reason: "<img src=x onerror=bad>" }] })], viewer, now);
  expect(html).not.toContain("<img");
  expect(html).toContain("&lt;img src=x onerror=bad&gt;");
});


// case: PCO-001
// case: PCO-003
// case: PCO-005
// case: PCO-006
// case: PPC-001
// case: PPC-002
test("finished rows separate provider API costs and mark only observed Anthropic subscription use", async () => {
  const a = acct();
  const turn = (provider: string, model: string, total: number, input: number, output: number, extra = {}) =>
    JSON.stringify({ type: "message_end", message: { role: "assistant", provider, model, usage: { input, output, cost: { total }, ...extra } } }) + "\n";
  const finish = async (title: string, requester: string | null, body: string | null, record = true) => {
    const { job, run } = a.start();
    a.store.db.run("UPDATE jobs SET title = ?, requested_by = ? WHERE id = ?", [title, requester, job.id]);
    if (body !== null) {
      a.put(run, "review.j1.a1.jsonl", body);
      a.put(run, "route.json", JSON.stringify({ job_attempt: 1, stats: { cost_usd: 1.25, input_tokens: 50, output_tokens: 10 } }));
      if (record) a.store.recordRunUsage(job.id, 1, await collectRunCost(run));
    }
    a.store.transition(job.id, "failed", "error");
    return job.id;
  };
  try {
    const subId = await finish("Sub review", "alice",
      turn("deepinfra-flux", "deepseek-ai/DeepSeek-V4.1-Flash-1017", 0.019, 1000, 100, { estimated_cost: 0.019 })
      + turn("openrouter-flux", "z-ai/glm-5.3-flash", 0.112, 1000000, 100000)
      + turn("anthropic-credits", "claude-sonnet-5-5", 0.3035, 100000, 10000, { cacheRead: 10000, cacheWrite: 1000 })
      + turn("claude-code", "claude-opus-5-5", 1.73, 200000, 40000, { cacheRead: 150000, cacheWrite: 20000 }));
    await finish("Metered review", null,
      turn("deepinfra-flux", "deepseek-ai/DeepSeek-V4.1-Flash-1017", 0.1, 1000, 100, { estimated_cost: 0.1 })
      + turn("openai-codex", "gpt-6-luna", 9, 1000, 1000));
    await finish("Unknown cost", "bob", null);
    const liveCodex = await finish("Unrecorded Codex usage", null,
      turn("openai-codex", "gpt-6-luna", 9, 1000, 1000), false);
    await finish("Partial review", null,
      turn("openrouter-flux", "z-ai/glm-5.3-flash", 0.112, 1000000, 100000)
      + JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "openrouter-flux", model: "z-ai/glm-5.3-flash", stopReason: "error" } }) + "\n");
    const rows = await dashboardJobs(a.store, a.dir);
    expect(rows.find(r => r.id === liveCodex)!.subscription_tokens).toBe(2000);
    const costs = rows.find(r => r.id === subId)!.provider_costs!;
    expect(costs.ds.cost_usd).toBeCloseTo(0.019);
    expect(costs.glm.cost_usd).toBeCloseTo(0.112);
    expect(costs.ant.cost_usd).toBeCloseTo(0.3035);
    expect(costs.other.cost_usd).toBeCloseTo(1.25);
    const html = renderHtml(rows, viewer, now, { query: `?filter=all&cost=${encodeURIComponent(subId)}` });
    expect(html).toContain('aria-label="Cost $1.68. Hide details"');
    expect(html).toContain('href="/?filter=all"');
    // Clicking anywhere outside the open pop-up closes it while keeping the other filters.
    expect(html).toContain('<a class="bdp-backdrop" href="/?filter=all"');
    expect(html).toContain("Claude · Anthropic API credits");
    expect(html).toContain("Claude subscription");
    expect(html).toContain(">used</span>");
    expect(html).toContain('<meta http-equiv="refresh" content="15">');
    expect(html).toContain('<span class="cost cost--none">—</span>');
  } finally { a.store.close(); }
});

// case: PPC-001
// case: PPC-002
test("sub-cent and partial provider totals render as plain rounded dollars without changing the recorded amount", () => {
  const bucket = (cost_usd: number, extra: Partial<ProviderCostSummary["ds"]> = {}): ProviderCostSummary["ds"] => ({
    cost_usd, cost_known: true, estimated: false, input_tokens: 0, output_tokens: 0, cache_tokens: 0, subscription_tokens: 0, subscription_cost_usd: 0, ...extra,
  });
  const costs: ProviderCostSummary = {
    ds: bucket(0.004, { estimated: true }),
    glm: bucket(0.004, { cost_known: false }),
    ant: bucket(0, { cost_known: false }),
    other: bucket(0),
    unknown: bucket(0),
    opencode_go: { calls: 0, fallbacks: 0, equivalent_usd: 0, fallback_limits: [] },
    anthropic_subscription_used: null,
  };
  const j = job({ id: "tiny", state: "completed", has_result: true, title: "Tiny costs", provider_costs: costs, cost_usd: 0.008 });
  const html = renderHtml([j], viewer, now, { query: "?cost=tiny" });
  expect(html).toContain('aria-label="Cost $0.01. Hide details"');
  expect(html).toContain("Claude subscription");
  expect(html).toContain(">unknown</span>");
  expect(j.provider_costs!.ds.cost_usd).toBe(0.004);
  expect(j.provider_costs!.glm.cost_usd).toBe(0.004);
  expect(j.provider_costs).toEqual(costs);
});

test("cost pop-up has no OpenCode Go section and shows finder cache hits per model", () => {
  const bucket = (cost_usd = 0): ProviderCostSummary["ds"] => ({
    cost_usd, cost_known: true, estimated: false, input_tokens: 0, output_tokens: 0, cache_tokens: 0, subscription_tokens: 0, subscription_cost_usd: 0,
  });
  const costs: ProviderCostSummary = {
    ds: bucket(.23), glm: bucket(.05), ant: bucket(), other: bucket(), unknown: bucket(),
    opencode_go: { calls: 2, fallbacks: 1, equivalent_usd: 1, fallback_limits: ["5 hour"] },
    cash_routes: [{ family: "glm", provider: "openrouter-flux", cost_usd: .05, fallback: true }],
    fallback_destinations: { "refuseless-flux": 1 },
    anthropic_subscription_used: false,
  };
  const j = job({ id: "c", state: "completed", provider_costs: costs, cost_usd: .28, cache_hits: [
    { model: "claude-haiku-5-5", cached_tokens: 900, input_tokens: 1000, rate: .9 },
    { model: "refuseless-flux/glm-5.3-flash", cached_tokens: 0, input_tokens: 0, rate: null },
  ] });
  const html = renderHtml([j], viewer, now, { query: "?cost=c" });
  expect(html).not.toMatch(/OpenCode Go|Go fallback|Go allowance|Go limit|Moved to/);
  expect(html).toContain('<div class="bd__line"><span>Haiku · 900 of 1,000</span><span>90%</span></div>');
  expect(html).not.toContain("GLM (Refuseless)");
  expect(renderHtml([job({ ...j, cache_hits: [j.cache_hits![1]!] })], viewer, now, { query: "?cost=c" })).not.toContain("Finder cache hits");
});

test("lane failure reasons normalise to short labels", () => {
  expect(laneFailureLabel("finder error: 402 This request's maximum cost exceeds your available credits.")).toBe("402 credits");
  expect(laneFailureLabel("finder error: 402 You need positive balance to do inference")).toBe("402 credits");
  expect(laneFailureLabel("finder error: 429 Too Many Requests")).toBe("429");
  expect(laneFailureLabel("output cap reached (49152 tokens) without an answer")).toBe("output cap");
  expect(laneFailureLabel("finder error: no model output for 90s on opencode-go/glm-5.3-flash (attempt 2)")).toBe("stall");
  expect(laneFailureLabel("finder error: Anthropic stream stalled while waiting for the next event")).toBe("stall");
  expect(laneFailureLabel("finder error: timeout after 900s on opencode-go/deepseek-v4.1-flash (attempt 2)")).toBe("timeout");
  expect(laneFailureLabel("finder error: unparseable output")).toBe("other");
});

test("degraded tooltip groups failed lanes by model and reason, largest first", () => {
  const fail = (i: number, model: string | null, family: string, reason: string) => ({ lane_id: `l#${i}`, family, model, reason });
  const failures = [
    ...Array.from({ length: 3 }, (_, i) => fail(i, "refuseless-flux/glm-5.3-flash-abliterated", "glm", "finder error: 402 This request's maximum cost exceeds your available credits.")),
    fail(10, "refuseless-flux/deepseek-v4.1-flash-fast", "ds", "finder error: timeout after 900s (attempt 2)"),
    fail(11, "anthropic-credits/claude-opus-5-5", "ant", "finder error: 402 credit balance is too low"),
    fail(12, "anthropic-credits/claude-haiku-5-5", "ant", "output cap reached (64000 tokens) without an answer"),
    fail(13, "refuseless-flux/glm-5.3-flash-abliterated", "glm", "finder error: no model output for 90s"),
    fail(14, null, "other", "finder error: empty model text"),
  ];
  expect(laneFailureSummary(failures)).toBe("GLM: 3 × 402 credits; DeepSeek: 1 × timeout; GLM: 1 × stall; Haiku: 1 × output cap; Opus: 1 × 402 credits; Other: 1 × other");
  const html = renderHtml([job({ id: "d", state: "completed", has_result: true, lane_failures: failures })], viewer, now);
  expect(html).toContain('title="Failed lanes: GLM: 3 × 402 credits; DeepSeek: 1 × timeout;');
});

// Accounting: real QueueStore, collector and dashboard over a temp work dir. Filesystem reads are observed, not faked.
const acctRoots: string[] = [];
afterEach(() => { for (const r of acctRoots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const BASE = "base-0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b";
const log = (provider: string, total: number) => `${JSON.stringify({ type: "message_end", message: { role: "assistant", provider, usage: { cost: { total } } } })}\n`;
function acct() {
  const dir = mkdtempSync(join(tmpdir(), "flux-dashboard-acct-")); acctRoots.push(dir);
  const store = new QueueStore(join(dir, "state.db"), 1);
  const put = (run: string, rel: string, body: string) => { mkdirSync(dirname(join(run, rel)), { recursive: true }); writeFileSync(join(run, rel), body); };
  const row = async (id: string) => (await dashboardJobs(store, dir)).find(j => j.id === id)!;
  let pr = 100;
  const start = () => { const job = store.enqueue({ repo: "owner/repo", pr: pr++, head_sha: `abcdef${pr}123456`, base_ref: "main" }).job; store.claimNext(); return { job, run: join(dir, "runs", job.id) }; };
  return { dir, store, put, row, start };
}

type Touched = { listed: string[]; recursive: string[]; read: string[] };
/** Every path the code under test enumerates or reads while `fn` runs. */
async function touched(fn: () => Promise<unknown>): Promise<Touched> {
  const rd = spyOn(fsp, "readdir"); const rf = spyOn(fsp, "readFile");
  try {
    await fn();
    const calls = rd.mock.calls as unknown as [string, { recursive?: boolean } | undefined][];
    return { listed: calls.map(c => String(c[0])), recursive: calls.filter(c => c[1]?.recursive).map(c => String(c[0])), read: (rf.mock.calls as unknown as [string][]).map(c => String(c[0])) };
  } finally { rd.mockRestore(); rf.mockRestore(); }
}

// case: CRA-001
test("only review artifacts contribute spend; top-level checkouts are never enumerated or read", async () => {
  const { store, put, row, start } = acct();
  const { job, run } = start();
  put(run, "finders/p0~correctness.j1.a1.jsonl", log("anthropic-credits", 0.1));
  put(run, "finders/tree/nested.j1.a1.jsonl", log("anthropic-credits", 0.1));
  put(run, "verify/base-run/v.j1.a1.jsonl", log("anthropic-credits", 0.05));
  put(run, "tree/logs/fixture.jsonl", log("anthropic-credits", 50));
  put(run, `${BASE}/logs/fixture.jsonl`, log("anthropic-credits", 49));
  put(run, "base-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/crash.jsonl", log("anthropic-credits", 0)); // earlier attempt's crash leftover
  const checkouts = ["tree", BASE, "base-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"].map(n => join(run, n));
  const inCheckout = (p: string) => checkouts.some(c => p === c || p.startsWith(`${c}/`));
  let shown: number | null | undefined;
  const live = await touched(async () => { shown = (await row(job.id)).cost_usd; });
  expect(shown).toBeCloseTo(0.25, 10);
  expect(live.listed.filter(inCheckout)).toEqual([]);
  expect(live.recursive).not.toContain(run);
  expect(live.read.filter(inCheckout)).toEqual([]);
  const recording = await touched(async () => store.recordRunUsage(job.id, 1, await collectRunCost(run)));
  expect(recording.listed.filter(inCheckout)).toEqual([]);
  expect(recording.read.filter(inCheckout)).toEqual([]);
  store.transition(job.id, "failed", "error");
  expect((await row(job.id)).cost_usd).toBeCloseTo(0.25, 10);
});

// case: CRA-002
test("a fully recorded terminal review shows its spend without scanning artifacts, before and after cleanup", async () => {
  const { store, put, row, start } = acct();
  const { job, run } = start();
  put(run, "finders/p0~correctness.j1.a1.jsonl", log("anthropic-credits", 0.5));
  put(run, "orchestrator.j1.a1.jsonl", log("anthropic-credits", 0.25));
  store.recordRunUsage(job.id, 1, await collectRunCost(run));
  store.transition(job.id, "failed", "error");
  const scanned = (t: Touched) => [...t.recursive, ...t.read.filter(p => p.endsWith(".jsonl")), ...t.listed.filter(p => p.startsWith(`${run}/`))];
  for (let i = 0; i < 3; i++) {
    let shown: number | null | undefined;
    expect(scanned(await touched(async () => { shown = (await row(job.id)).cost_usd; }))).toEqual([]);
    expect(shown).toBeCloseTo(0.75, 10);
  }
  rmSync(run, { recursive: true, force: true });
  let after: number | null | undefined;
  expect(scanned(await touched(async () => { after = (await row(job.id)).cost_usd; }))).toEqual([]);
  expect(after).toBeCloseTo(0.75, 10);
});

// case: CRA-003
test("legacy and partially recorded terminal reviews keep their full cost, overlap counted once", async () => {
  const { store, put, row, start } = acct();
  const legacy = start();
  put(legacy.run, "orchestrator.j1.a1.jsonl", log("anthropic-credits", 0.4));
  store.transition(legacy.job.id, "failed", "error");
  const partial = start();
  put(partial.run, "finders/p0~correctness.j1.a1.jsonl", log("anthropic-credits", 0.2));
  store.db.run(
    `INSERT INTO run_usage (job_id, source, invocation, attempt, cost_usd, cost_known, input_tokens, output_tokens, cache_tokens, recorded_at) VALUES (?, ?, ?, 1, 0.2, 1, 0, 0, 0, ?)`,
    [partial.job.id, "finders/p0~correctness.j1.a1.jsonl", "finders/p0~correctness.j1.a1.jsonl", new Date().toISOString()],
  ); // ingestion stopped after one row: no completion marker
  put(partial.run, "orchestrator.j1.a1.jsonl", log("anthropic-credits", 0.4));
  store.transition(partial.job.id, "failed", "error");
  for (let i = 0; i < 2; i++) {
    expect((await row(legacy.job.id)).cost_usd).toBeCloseTo(0.4, 10);
    expect((await row(partial.job.id)).cost_usd).toBeCloseTo(0.6, 10);
  }
});

// case: CRA-004
test("older ledger rows never conceal a latest attempt whose recording failed", async () => {
  const { store, put, row, start } = acct();
  const { job, run } = start();
  put(run, "orchestrator.j1.a1.jsonl", log("anthropic-credits", 0.3));
  store.recordRunUsage(job.id, 1, await collectRunCost(run));
  store.transition(job.id, "failed", "error");
  store.requeue(job.id, null); store.claimNext();
  put(run, "orchestrator.j2.a1.jsonl", log("anthropic-credits", 0.2));
  put(run, "finders/p0~correctness.j2.a1.jsonl", log("anthropic-credits", 0.25));
  // One latest-attempt artifact is unreadable while recording: readable spend is recorded, the attempt is not marked
  // complete, and display keeps counting what it can read.
  const real = fsp.readFile;
  const rf = spyOn(fsp, "readFile").mockImplementation(((path: string, ...rest: unknown[]) =>
    String(path).endsWith("orchestrator.j2.a1.jsonl")
      ? Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" }))
      : (real as (...a: unknown[]) => Promise<unknown>)(path, ...rest)) as typeof fsp.readFile);
  try {
    store.recordRunUsage(job.id, 2, await collectRunCost(run));
    store.transition(job.id, "failed", "error");
    expect(store.monthSpendUsd(new Date())).toBeCloseTo(0.55, 10);
    expect((await row(job.id)).cost_usd).toBeCloseTo(0.55, 10); // older ledger plus the readable latest spend
  } finally { rf.mockRestore(); }
  expect((await row(job.id)).cost_usd).toBeCloseTo(0.75, 10);
  store.recordRunUsage(job.id, 2, await collectRunCost(run));
  store.recordRunUsage(job.id, 2, await collectRunCost(run));
  expect(store.monthSpendUsd(new Date())).toBeCloseTo(0.75, 10);
  rmSync(run, { recursive: true, force: true });
  expect((await row(job.id)).cost_usd).toBeCloseTo(0.75, 10);
});

// case: CRA-005
test("active-attempt spend stays visible as it grows and after recording", async () => {
  const { store, put, row, start } = acct();
  const { job, run } = start();
  put(run, "orchestrator.j1.a1.jsonl", log("anthropic-credits", 0.3));
  store.recordRunUsage(job.id, 1, await collectRunCost(run));
  store.transition(job.id, "failed", "error");
  store.requeue(job.id, null); store.claimNext();
  put(run, "finders/p0~correctness.j2.a1.jsonl", log("anthropic-credits", 0.1));
  expect((await row(job.id)).cost_usd).toBeCloseTo(0.4, 10);
  put(run, "finders/p1~style.j2.a1.jsonl", log("anthropic-credits", 0.15));
  expect((await row(job.id)).cost_usd).toBeCloseTo(0.55, 10);
  store.recordRunUsage(job.id, 2, await collectRunCost(run));
  store.transition(job.id, "failed", "error");
  for (let i = 0; i < 2; i++) expect((await row(job.id)).cost_usd).toBeCloseTo(0.55, 10);
});

// case: CRA-006
test("unknown-cost spend stays flagged from live display through recorded accounting; decoys add nothing", async () => {
  const { store, put, row, start } = acct();
  const { job, run } = start();
  put(run, "finders/p0~correctness.j1.a1.jsonl", log("mystery-provider", 3));
  put(run, "orchestrator.j1.a1.jsonl", log("anthropic-credits", 0.2));
  put(run, "tree/logs/x.jsonl", log("anthropic-credits", 9));
  put(run, `${BASE}/logs/x.jsonl`, log("anthropic-credits", 9));
  const live = await row(job.id);
  expect([live.cost_usd, live.cost_unknown]).toEqual([0.2, true]);
  store.recordRunUsage(job.id, 1, await collectRunCost(run));
  store.recordRunUsage(job.id, 1, await collectRunCost(run));
  store.transition(job.id, "failed", "error");
  for (let i = 0; i < 2; i++) {
    const done = await row(job.id);
    expect([done.cost_usd, done.cost_unknown]).toEqual([0.2, true]);
  }
});
