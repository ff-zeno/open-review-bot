import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dashboardJobs } from "../dashboard/index.ts";
import type { BuildPacketsResult } from "../finders/types.ts";
import type { StageRouting } from "../lib/types.ts";
import type { LlmCall, LlmResult } from "../llm/client.ts";
import { assignLaneIds } from "../finders/write-run.ts";
import { collectRunCost } from "../metrics/run-cost.ts";
import { QueueStore } from "../queue/store.ts";
import { relatedContextOrEmpty, runFinderEnsemble, warnColdSiblings } from "./index.ts";


const dirs: string[] = [];
afterAll(async () => { for (const dir of dirs) await Bun.$`trash -- ${dir}`.quiet().nothrow(); });

function answer(model: string, text: string, cost = 0): LlmResult {
  const now = Date.now();
  const slash = model.indexOf('/');
  return {
    provider: model.slice(0, slash), model: model.slice(slash + 1), text, stopReason: 'stop', timedOut: false, stalled: false,
    usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } },
    startedAt: now, completedAt: now,
  };
}
const finding = (title: string) => ({severity:'HIGH', category:'correctness', confidence:'high', file:'a.go', line:1, title, problem:'nil', evidence:'x.Foo()', fix:'guard', agent_prompt:'guard'});

async function setup(critical: boolean, frontier: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'ensemble-')); dirs.push(root);
  await mkdir(join(root, 'prompts'));
  await Bun.write(join(root, 'prompts/correctness.md'), 'Find bugs');
  const log: string[] = [];
  const call: LlmCall = async req => { log.push(req.model); return answer(req.model, JSON.stringify({findings:[finding(req.model)]})); };
  const cluster = {id:'pkg',files:['a.go'],lanes:['correctness'],tags:[],tokens:1, compressed:{total_tokens:1,dropped:[],files:[{path:'a.go',status:'modified',risk:1,tokens:1,patch:'+x.Foo()'}]},relmap:{},hints:[]};
  const built = {packets:[{id:'p0',tokens:1,lanes:['correctness'],clusters:[cluster]}], passes:[{packet_id:'p0',lane:'correctness',cluster_ids:['pkg']}],plan:{clusters:[{...cluster,critical_finder:critical}]}} as unknown as BuildPacketsResult;
  const stages: StageRouting["finders"] = {models:['fake/a','fake/b'].map(model => ({model,thinking:null})),extra_models:[],frontier:frontier?{model:'fake/frontier',thinking:null,fallbacks:[]}:null,timeout_s:5,concurrency:8};
  const run = () => runFinderEnsemble({built,stages,runDir:root,promptDir:join(root,'prompts'),call,log:() => {}});
  return {run, root, built, stages, calls: async () => [...log]};
}
test('ensemble executes both models and preserves model attribution on replay', async () => {
  const {run,calls} = await setup(false,false);
  const rows = await run();
  expect((await calls()).sort()).toEqual(['fake/a','fake/b']);
  expect(rows.map(r => [r.model,r.result.findings[0]?.title])).toEqual([['fake/a','fake/a'],['fake/b','fake/b']]);
  expect(assignLaneIds(rows.map(r => r.pass))).toEqual(['correctness','correctness#2']);
  const replay = await run();
  expect((await calls()).sort()).toEqual(['fake/a','fake/b']);
  expect(replay.map(r => r.result.findings[0]?.title)).toEqual(['fake/a','fake/b']);
});
test('model groups overlap while records retain model and pass order', async () => {
  const { root, built, stages } = await setup(false, false);
  built.packets.push({ ...built.packets[0]!, id: 'p1' });
  built.passes.push({ ...built.passes[0]!, packet_id: 'p1' });
  stages.concurrency = 1;
  stages.timeout_s = 30;
  const events: { model: string; phase: string }[] = [];
  const bStarted = Promise.withResolvers<void>();
  const call: LlmCall = async req => {
    events.push({ model: req.model, phase: 'start' });
    if (req.model === 'fake/b') bStarted.resolve();
    else { await bStarted.promise; events.push({ model: req.model, phase: 'saw-b' }); }
    events.push({ model: req.model, phase: 'end' });
    return answer(req.model, JSON.stringify({findings:[]}));
  };
  const rows = await runFinderEnsemble({ built, stages, runDir: root, promptDir: join(root, 'prompts'), call, log: () => {} });
  expect(events.filter(e => e.phase === 'start')).toHaveLength(4);
  expect(events.filter(e => e.model === 'fake/a' && e.phase === 'end')).toHaveLength(2);
  expect(events.some(e => e.model === 'fake/a' && e.phase === 'saw-b')).toBe(true);
  expect(rows.map(row => [row.model, row.pass.packet_id])).toEqual([
    ['fake/a', 'p0'], ['fake/a', 'p1'], ['fake/b', 'p0'], ['fake/b', 'p1'],
  ]);
});
test('critical clusters receive a separately attributed frontier lane', async () => {
  const {run,calls} = await setup(true,true);
  const rows = await run();
  const executed = await calls();
  expect([...executed].sort()).toEqual(['fake/a','fake/b','fake/frontier']);
  expect(rows.map(r => r.model)).toEqual(['fake/a','fake/b','fake/frontier']);
  expect(rows[2]?.result.findings[0]?.title).toBe('fake/frontier');
});
test('configured frontier is not run for noncritical clusters', async () => {
  const {run,calls} = await setup(false,true); await run();
  expect((await calls()).sort()).toEqual(['fake/a','fake/b']);
});
test('a past prepare deadline writes partial.json and keeps no skipped records', async () => {
  const {root, built, stages} = await setup(false, false);
  const rows = await runFinderEnsemble({
    built, stages, runDir: root, promptDir: join(root, 'prompts'), call: async req => answer(req.model, '{}'), log: () => {},
    deadlineMs: Date.now() - 1,
  });
  expect(rows).toEqual([]);
  const partial = JSON.parse(await Bun.file(join(root, 'partial.json')).text()) as { skipped_passes: number };
  expect(partial.skipped_passes).toBeGreaterThan(0);
});
test('a sibling reading under half its prefix from cache logs a cache warning', async () => {
  const {root, built, stages} = await setup(false, false);
  built.passes.push({ ...built.passes[0]!, lane: 'security' });
  await Bun.write(join(root, 'prompts/security.md'), 'Find security bugs');
  stages.models = [{ model: 'anthropic-credits/claude-haiku-5-5', thinking: 'high' }];
  let n = 0;
  const call: LlmCall = async req => {
    req.onMessageStart?.();
    const res = answer(req.model, JSON.stringify({findings:[]}));
    res.usage = n++ === 0 ? { ...res.usage, cacheWrite: 4000 } : { ...res.usage, cacheRead: 1000 };
    return res;
  };
  const warnings: string[] = [];
  await runFinderEnsemble({ built, stages, runDir: root, promptDir: join(root, 'prompts'), call, log: m => warnings.push(m) });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('read 1000 of 4000 prefix tokens');
});

// case: CRA-007
test("a failed finder group waits for its started sibling, so the sibling's billed spend is accounted once", async () => {
  const work = await mkdtemp(join(tmpdir(), 'ensemble-late-')); dirs.push(work);
  const store = new QueueStore(join(work, 'state.db'), 1);
  const job = store.enqueue({ repo: 'owner/repo', pr: 7, head_sha: 'abcdef123456', base_ref: 'main' }).job;
  store.claimNext();
  const attempt = store.get(job.id)!.attempt;
  const runDir = join(work, 'runs', job.id);
  await mkdir(join(runDir, 'prompts'), { recursive: true });
  await Bun.write(join(runDir, 'prompts/correctness.md'), 'Find bugs');
  // fake/a is a billed call whose log lands after fake/b has already failed.
  const calls: string[] = [];
  const call: LlmCall = async req => {
    calls.push(req.model);
    await Bun.sleep(300);
    return { ...answer(req.model, JSON.stringify({findings:[]}), 0.45), provider: 'anthropic-credits' };
  };
  // fake/b fails before calling the model: its work dir path is taken by a file.
  await mkdir(join(runDir, 'finder-work'), { recursive: true });
  await Bun.write(join(runDir, 'finder-work', encodeURIComponent('fake/b')), 'not a directory');
  const cluster = {id:'pkg',files:['a.go'],lanes:['correctness'],tags:[],tokens:1, compressed:{total_tokens:1,dropped:[],files:[{path:'a.go',status:'modified',risk:1,tokens:1,patch:'+x.Foo()'}]},relmap:{},hints:[]};
  const built = {packets:[{id:'p0',tokens:1,lanes:['correctness'],clusters:[cluster]}], passes:[{packet_id:'p0',lane:'correctness',cluster_ids:['pkg']}],plan:{clusters:[{...cluster,critical_finder:false}]}} as unknown as BuildPacketsResult;
  const stages: StageRouting["finders"] = {models:['fake/a','fake/b'].map(model => ({model,thinking:null})),extra_models:[],frontier:null,timeout_s:30,concurrency:8};

  const failure = await runFinderEnsemble({ built, stages, runDir, promptDir: join(runDir, 'prompts'), call, jobAttempt: attempt, log: () => {} }).then(() => null, (e: unknown) => e);
  expect(failure).toBeInstanceOf(Error);
  expect(`${(failure as NodeJS.ErrnoException).path ?? ''} ${(failure as Error).message}`).toContain('fake%2Fb');

  // The worker's failure path: fail the job, then record the run directory's spend (a retry records again).
  store.transition(job.id, 'failed', 'error');
  const collection = await collectRunCost(runDir);
  expect(collection.complete).toBe(true);
  store.recordRunUsage(job.id, attempt, collection);
  store.recordRunUsage(job.id, attempt, await collectRunCost(runDir));
  expect(store.monthSpendUsd(new Date())).toBeCloseTo(0.45, 10);
  expect(calls).toEqual(['fake/a']);
  const cost = async () => (await dashboardJobs(store, work)).find(j => j.id === job.id)!.cost_usd;
  expect(await cost()).toBeCloseTo(0.45, 10);
  expect(await cost()).toBeCloseTo(0.45, 10);
  await rm(runDir, { recursive: true, force: true });
  expect(await cost()).toBeCloseTo(0.45, 10);
  store.close();
});

test("warnColdSiblings: a sibling that failed (429 with zero usage) is not a cache miss; a cold success is", () => {
  const items = [0, 1, 2].map(() => ({ model: "anthropic-credits/claude-haiku-5-5", group: "g" }));
  const zero = { cacheRead: 0, cacheWrite: 0 };
  const results = [{ usage: { cacheRead: 0, cacheWrite: 50_000 } }, { usage: zero, error: "finder error: 429 rate limited 5 times" }, { usage: zero }];
  const logs: string[] = [];
  warnColdSiblings(items, results, new Set([0]), [50_000, 50_000, 50_000], m => logs.push(m));
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain("sibling read 0 of 50000");
});

test("relatedContextOrEmpty logs and returns an empty map when the pack fails, but rethrows aborts", async () => {
  const logs: string[] = [];
  const failing = { relatedContext: async () => { throw new Error("spawn go ENOENT"); } };
  expect(await relatedContextOrEmpty(failing, '/nonexistent', '', m => logs.push(m))).toEqual({});
  expect(logs).toEqual(['relmap skipped: spawn go ENOENT']);
  const aborted = { relatedContext: async () => { throw new DOMException('aborted', 'AbortError'); } };
  await expect(relatedContextOrEmpty(aborted, '/nonexistent', '', m => logs.push(m))).rejects.toThrow('aborted');
  const ctl = new AbortController();
  ctl.abort();
  await expect(relatedContextOrEmpty(failing, '/nonexistent', '', m => logs.push(m), ctl.signal)).rejects.toBeDefined();
  expect(logs).toHaveLength(1);
});
