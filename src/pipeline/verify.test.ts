import { afterAll, describe, expect, test } from "bun:test";
import { watch } from "node:fs";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Candidate, CandidateGroup, ConsolidatedReport, Manifest } from "../lib/types.ts";
import { identityDecision } from "../finders/shape.ts";
import { loadMemorySkips, type PriorFinding } from "../memory/index.ts";
import { assembleReview } from "../orchestrate/assemble.ts";
import { buildOrchestratorInput } from "../orchestrate/input.ts";
import { identityMerge } from "../orchestrate/merge.ts";
import { mapVerdicts } from "../orchestrate/verdicts.ts";
import { buildPostPlan } from "../post/render.ts";
import { runPipelineVerify } from "./verify.ts";

// Fake omp. Model "fake/ok" answers upheld for every item; "fake/hang" starts a grandchild `sleep`
// (pid in child.pid) and never answers; "fake/flaky" hangs on its first call, answers afterwards.
// Real wall-clock is deliberate: the code under test kills a real process group, which fake timers cannot drive;
// timeoutSec is 1 to keep each hang short.
const FAKE = `#!/usr/bin/env bun
import { dirname } from "node:path";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
if (argv.includes("--no-extensions")) throw new Error("profile compaction plugins must remain enabled");
const model = argv[argv.indexOf("--model") + 1];
const batchPath = argv.filter(a => a.startsWith("@")).pop().slice(1);
const dir = dirname(batchPath);
appendFileSync(dir + "/calls.log", model + "\\n");
const batch = await Bun.file(batchPath).json();
appendFileSync(dir + "/inputs.log", JSON.stringify(batch.items.map(it => it.finding_id)) + "\\n");
const flakyFirst = model === "fake/flaky" && !existsSync(dir + "/flaky.seen");
if (model === "fake/flaky") writeFileSync(dir + "/flaky.seen", "");
if (model === "fake/hang" || flakyFirst) {
  const child = Bun.spawn(["sleep", "300"]);
  writeFileSync(dir + "/child.pid", String(child.pid));
  await Bun.sleep(300_000);
}
const rows = batch.items.map(it => {
  if (model === "fake/refute") {
    return { finding_id: it.finding_id, verdict: "refuted", reason: "not real " + model, counter_evidence: it.evidence || "func A() {}" };
  }
  return { finding_id: it.finding_id, verdict: "upheld", reason: "ok " + model };
});
if (model === "fake/partial") {
  rows.splice(1);
}
if (model === "fake/duplicate") rows.unshift({finding_id: rows[0].finding_id, verdict: "invalid", reason: ""});
console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_end", content: JSON.stringify(rows) } }));
if (model === "fake/exit" || model === "fake/partial") process.exit(1);
`;

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await Bun.$`trash -- ${d}`.quiet().nothrow();
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "verify-"));
  dirs.push(root);
  await mkdir(join(root, "head"));
  await writeFile(join(root, "head/a.go"), "package a\nfunc A() {}\n");
  await writeFile(join(root, "omp"), FAKE);
  await chmod(join(root, "omp"), 0o755);
  const candidates = ["c1", "c2"].map(
    id => ({ id, title: `t ${id}`, problem: "p", evidence: "func A() {}", file: "a.go", line: 2, severity: "medium", category: "bug" }) as unknown as Candidate,
  );
  const run = (primary: string, fallbacks: string[], retries: number) =>
    runPipelineVerify({
      candidates,
      headDir: join(root, "head"),
      outDir: join(root, "out"),
      primary: { model: primary, thinking: null },
      fallbacks: fallbacks.map(model => ({ model, thinking: null })),
      concurrency: 2,
      timeoutSec: 1,
      retries,
      ompBin: join(root, "omp"),
    });
  const calls = async () => (await Bun.file(join(root, "out/verify/calls.log")).text()).trim().split("\n");
  const inputs = async () => (await Bun.file(join(root, "out/verify/inputs.log")).text()).trim().split("\n").map(line => JSON.parse(line));
  const childAlive = async () => {
    const pid = Number(await Bun.file(join(root, "out/verify/child.pid")).text());
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  return { run, calls, childAlive, inputs };
}
  test("full coverage survives a nonzero exit without retrying", async () => {
    const { run, calls } = await setup();
    const rows = await run("fake/exit", ["fake/hang"], 1);
    expect(await calls()).toEqual(["fake/exit"]);
    expect(rows.map(r => [r.finding_id, r.verdict])).toEqual([["c1", "upheld"], ["c2", "upheld"]]);
  });

  test("partial coverage survives a later timeout and only unresolved ids retry", async () => {
    const { run, calls, inputs } = await setup();
    const rows = await run("fake/partial", ["fake/hang"], 0);
    expect(await calls()).toEqual(["fake/partial", "fake/hang"]);
    expect(await inputs()).toEqual([["c1", "c2"], ["c2"]]);
    expect(rows.map(r => [r.finding_id, r.verdict])).toEqual([["c1", "upheld"], ["c2", "inconclusive"]]);
  });

test("valid duplicate verdict beats an earlier malformed row without retry", async () => {
  const {run,calls} = await setup();
  const rows = await run("fake/duplicate", ["fake/hang"], 0);
  expect(await calls()).toEqual(["fake/duplicate"]);
  expect(rows.map(r => [r.finding_id, r.verdict])).toEqual([["c1", "upheld"], ["c2", "upheld"]]);
});

describe("runPipelineVerify timeouts", () => {
  test("a hanging batch is killed with its process group and retried on the primary", async () => {
    const { run, calls, childAlive } = await setup();
    const t0 = performance.now();
    const rows = await run("fake/flaky", [], 1);
    expect(performance.now() - t0).toBeLessThan(8_000);
    expect(await calls()).toEqual(["fake/flaky", "fake/flaky"]);
    expect(await childAlive()).toBe(false);
    expect(rows.map(r => [r.finding_id, r.verdict])).toEqual([["c1", "upheld"], ["c2", "upheld"]]);
  });

  test("the fallback model runs after the primary's retries time out", async () => {
    const { run, calls } = await setup();
    const rows = await run("fake/hang", ["fake/ok"], 1);
    expect(await calls()).toEqual(["fake/hang", "fake/hang", "fake/ok"]);
    expect(rows.every(r => r.verdict === "upheld" && r.reason === "ok fake/ok")).toBe(true);
  });

  test("exhausted attempts yield inconclusive rows for every id", async () => {
    const { run, calls } = await setup();
    const rows = await run("fake/hang", ["fake/hang"], 0);
    expect(await calls()).toEqual(["fake/hang", "fake/hang"]);
    expect(rows.map(r => r.finding_id)).toEqual(["c1", "c2"]);
    for (const r of rows) {
      expect(r.verdict).toBe("inconclusive");
    }
  });
});

describe("HIGH/CRITICAL second look", () => {
  test("a second trusted model can un-refute HIGH findings; MEDIUM stays refuted", async () => {
    const root = await mkdtemp(join(tmpdir(), "verify-"));
    dirs.push(root);
    await mkdir(join(root, "head"));
    await writeFile(join(root, "head/a.go"), "package a\nfunc A() {}\n");
    await writeFile(join(root, "omp"), FAKE);
    await chmod(join(root, "omp"), 0o755);
    const candidates = [
      { id: "c1", title: "t c1", problem: "p", evidence: "func A() {}", file: "a.go", line: 2, severity: "HIGH", category: "correctness" },
      { id: "c2", title: "t c2", problem: "p", evidence: "func A() {}", file: "a.go", line: 2, severity: "MEDIUM", category: "correctness" },
    ] as unknown as Candidate[];
    const rows = await runPipelineVerify({
      candidates,
      headDir: join(root, "head"),
      outDir: join(root, "out"),
      primary: { model: "fake/refute", thinking: null },
      fallbacks: [{ model: "fake/ok", thinking: null }],
      concurrency: 2,
      timeoutSec: 1,
      retries: 0,
      ompBin: join(root, "omp"),
    });
    const calls = (await Bun.file(join(root, "out/verify/calls.log")).text()).trim().split("\n");
    expect(calls).toEqual(["fake/refute", "fake/ok"]);
    const byId = Object.fromEntries(rows.map(r => [r.finding_id, r]));
    expect(byId.c1?.verdict).toBe("upheld");
    expect(byId.c1?.model).toBe("fake/ok");
    expect(byId.c2?.verdict).toBe("refuted");
    expect(byId.c2?.model).toBe("fake/refute");
  });
});

describe("lean verify and finding memory", () => {
  function full(id: string, over: Partial<Candidate> = {}): Candidate {
    return {
      id,
      source: "lane",
      lane: "correctness",
      origin: "model-a",
      severity: "HIGH",
      category: "correctness",
      confidence: "high",
      file: "a.go",
      line: 2,
      title: `t ${id}`,
      problem: "p",
      evidence: "func A() {}",
      fix: "f",
      agent_prompt: "a",
      ...over,
    };
  }

  function group(members: string[], over: Partial<CandidateGroup> = {}): CandidateGroup {
    return { id: "G1", members, file: "a.go", line: 2, agreement: members.length, lanes: ["correctness"], evidence: "ok", in_diff: true, ...over };
  }

  async function env() {
    const root = await mkdtemp(join(tmpdir(), "verify-lean-"));
    dirs.push(root);
    await mkdir(join(root, "head"));
    await writeFile(join(root, "head/a.go"), "package a\nfunc A() {}\n");
    await writeFile(join(root, "omp"), FAKE);
    await chmod(join(root, "omp"), 0o755);
    return root;
  }

  test("representative verify reduces calls and copies verdicts", async () => {
    const root = await env();
    const candidates = [full("c1", { origin: "model-a" }), full("c2", { origin: "model-b", lane: "security" })];
    const rows = await runPipelineVerify({
      candidates,
      groups: [group(["c1", "c2"])],
      headDir: join(root, "head"),
      outDir: join(root, "out"),
      primary: { model: "fake/ok", thinking: null },
      fallbacks: [],
      concurrency: 1,
      timeoutSec: 1,
      retries: 0,
      ompBin: join(root, "omp"),
    });
    const inputs = (await Bun.file(join(root, "out/verify/inputs.log")).text()).trim().split("\n").map(line => JSON.parse(line));
    expect(inputs).toEqual([["c1"]]);
    const byId = Object.fromEntries(rows.map(r => [r.finding_id, r]));
    expect(byId.c1?.verdict).toBe("upheld");
    expect(byId.c2?.verdict).toBe("upheld");
    expect(byId.c2?.reason).toBe(byId.c1?.reason);
  });

  test("single-model LOW is dropped and counted; two-model LOW is verified", async () => {
    const root = await env();
    const solo = full("s", { severity: "LOW", origin: "model-a", file: "a.go", line: 2, title: "nit solo" });
    const a = full("a", { severity: "LOW", origin: "model-a", title: "unused import" });
    const b = full("b", { severity: "LOW", origin: "model-b", lane: "hygiene", title: "unused import" });
    const rows = await runPipelineVerify({
      candidates: [solo, a, b],
      groups: [
        group(["s"], { id: "G1", agreement: 1 }),
        group(["a", "b"], { id: "G2", agreement: 2 }),
      ],
      headDir: join(root, "head"),
      outDir: join(root, "out"),
      primary: { model: "fake/ok", thinking: null },
      fallbacks: [],
      concurrency: 1,
      timeoutSec: 1,
      retries: 0,
      ompBin: join(root, "omp"),
    });
    const summary = await Bun.file(join(root, "out/verify/summary.json")).json();
    expect(summary.skipped_single_model_low).toBe(1);
    expect(summary.verified).toBe(1);
    const byId = Object.fromEntries(rows.map(r => [r.finding_id, r]));
    expect(byId.s?.verdict).toBe("refuted");
    expect(byId.s?.reason).toContain("single-model LOW/NIT");
    expect(byId.a?.verdict).toBe("upheld");
    expect(byId.b?.verdict).toBe("upheld");
  });

  test("refuted repeat is dropped; posted repeat is still-open; won't-fix is silent", async () => {
    const root = await env();
    const priors: PriorFinding[] = [
      { repo: "org/repo", fingerprint: "111111111111", file: "a.go", line: 2, title: "t refuted", outcome: "refuted", first_raised_pr: 1, source_pr: 1, source_job_id: "j1" },
      { repo: "org/repo", fingerprint: "222222222222", file: "a.go", line: 2, title: "t posted", outcome: "posted", first_raised_pr: 2, source_pr: 2, source_job_id: "j2", url: "https://github.com/org/repo/pull/2" },
      { repo: "org/repo", fingerprint: "333333333333", file: "a.go", line: 2, title: "t wont", outcome: "wontfix", reason: "works as designed", first_raised_pr: 3, source_pr: 3, source_job_id: "j3" },
    ];
    const rows = await runPipelineVerify({
      candidates: [
        full("r", { title: "t refuted" }),
        full("p", { title: "t posted", severity: "LOW" }),
        full("w", { title: "t wont" }),
      ],
      prior: priors,
      headDir: join(root, "head"),
      outDir: join(root, "out"),
      primary: { model: "fake/ok", thinking: null },
      fallbacks: [],
      concurrency: 1,
      timeoutSec: 1,
      retries: 0,
      ompBin: join(root, "omp"),
    });
    const summary = await Bun.file(join(root, "out/verify/summary.json")).json();
    expect(summary.skipped_refuted_before).toBe(1);
    expect(summary.still_open).toBe(1);
    expect(summary.skipped_wontfix).toBe(1);
    expect(summary.verified).toBe(0);
    const byId = Object.fromEntries(rows.map(r => [r.finding_id, r]));
    expect(byId.r?.reason).toContain("refuted in an earlier review");
    expect(byId.p?.reason).toContain("still open from an earlier review");
    expect(byId.w?.reason).toContain("won't-fix: works as designed");
    expect(await Bun.file(join(root, "out/verify/calls.log")).exists()).toBe(false);
  });

  test("still-open prior finding reaches open_minor_findings and the summary, not as a new finding", async () => {
    const root = await env();
    const candidate = full("p", { title: "t posted", severity: "LOW" });
    const prior: PriorFinding[] = [{
      repo: "org/repo",
      fingerprint: "222222222222",
      file: "a.go",
      line: 2,
      title: "t posted",
      outcome: "posted",
      first_raised_pr: 2,
      source_pr: 2,
      source_job_id: "j2",
      url: "https://github.com/org/repo/pull/2",
    }];
    await runPipelineVerify({
      candidates: [candidate],
      groups: [group(["p"])],
      prior,
      headDir: join(root, "head"),
      outDir: join(root, "out"),
      primary: { model: "fake/ok", thinking: null },
      fallbacks: [],
      concurrency: 1,
      timeoutSec: 1,
      retries: 0,
      ompBin: join(root, "omp"),
    });
    const memorySkips = await loadMemorySkips(join(root, "out"));
    expect(memorySkips.map(s => s.reason)).toEqual(["still_open"]);

    const report: ConsolidatedReport = {
      schema_version: 1,
      job_id: "job-1",
      head_sha: "0".repeat(40),
      candidates: [candidate],
      groups: [group(["p"])],
      lanes: [{ id: "correctness", model: "fake/ok", status: "completed", findings: 1 }],
    };
    const verdictRows = await Bun.file(join(root, "out/verify/verdicts.json")).json();
    const merged = identityMerge(report);
    const input = buildOrchestratorInput(report, merged, mapVerdicts(report, verdictRows));
    const decision = identityDecision(input, "compact");
    const assembled = await assembleReview(report, merged, input, decision, join(root, "head"), { memorySkips });
    expect(assembled.review.findings).toEqual([]);
    expect(assembled.review.open_minor_findings).toEqual([{
      fingerprint: "222222222222",
      path: "a.go",
      line: 2,
      title: "t posted",
      first_raised_pr: 2,
    }]);
    expect(assembled.review.dropped.some(d => d.reason.includes("still open from an earlier review"))).toBe(true);

    const withoutMemory = await assembleReview(report, merged, input, decision, join(root, "head"));
    expect(withoutMemory.review.findings).toEqual([]);
    expect(withoutMemory.review.open_minor_findings).toEqual([]);

    const manifest: Manifest = {
      schema_version: 1,
      job_id: "job-1",
      repo: "org/repo",
      pr: 9,
      head_sha: "0".repeat(40),
      base_sha: "1".repeat(40),
      base_ref: "main",
      created_at: "2026-01-01T00:00:00.000Z",
      max_inline: 15,
      lanes: [],
    };
    const plan = buildPostPlan(assembled.review, manifest, { "a.go": [[1, 10]] });
    expect(plan.summaryMarkdown).toContain("Still open from an earlier review:");
    expect(plan.summaryMarkdown).toContain("a.go:2 t posted");
    expect(plan.inline).toHaveLength(0);
  });
});

describe("runPipelineVerify spawn error fallback", () => {
  test("missing CLI binary records a failed attempt and continues to fallback", async () => {
    const root = await mkdtemp(join(tmpdir(), "verify-spawn-"));
    dirs.push(root);
    await mkdir(join(root, "head"));
    await writeFile(join(root, "head/a.go"), "package a\nfunc A() {}\n");
    await writeFile(join(root, "omp"), FAKE);
    await chmod(join(root, "omp"), 0o755);
    const candidates = [
      { id: "c1", title: "t c1", problem: "p", evidence: "func A() {}", file: "a.go", line: 2, severity: "HIGH", category: "correctness" },
    ] as unknown as Candidate[];

    const rows = await runPipelineVerify({
      candidates,
      headDir: join(root, "head"),
      outDir: join(root, "out-fallback"),
      primary: { model: "fake/missing-runner", thinking: null, runner: "invalid-runner" as never },
      fallbacks: [{ model: "fake/ok", thinking: null, runner: "omp" }],
      concurrency: 1,
      timeoutSec: 2,
      retries: 0,
      ompBin: join(root, "omp"),
    });
    expect(rows.map(r => [r.finding_id, r.verdict, r.model])).toEqual([["c1", "upheld", "fake/ok"]]);
    const timings = await Bun.file(join(root, "out-fallback/verify/timings.json")).json();
    expect(timings.batches).toHaveLength(2);
    expect(timings.batches[0]).toMatchObject({ attempt: 1, model: "fake/missing-runner", ok: false });
    expect(timings.batches[1]).toMatchObject({ attempt: 2, model: "fake/ok", ok: true });
  });

  test("missing ompBin across all attempts yields inconclusive rows instead of throwing ENOENT", async () => {
    const root = await mkdtemp(join(tmpdir(), "verify-enoent-"));
    dirs.push(root);
    await mkdir(join(root, "head"));
    await writeFile(join(root, "head/a.go"), "package a\nfunc A() {}\n");
    const candidates = [
      { id: "c1", title: "t c1", problem: "p", evidence: "func A() {}", file: "a.go", line: 2, severity: "HIGH", category: "correctness" },
    ] as unknown as Candidate[];

    const rows = await runPipelineVerify({
      candidates,
      headDir: join(root, "head"),
      outDir: join(root, "out-enoent"),
      primary: { model: "fake/a", thinking: null, runner: "omp" },
      fallbacks: [{ model: "fake/b", thinking: null, runner: "omp" }],
      concurrency: 1,
      timeoutSec: 2,
      retries: 0,
      ompBin: join(root, "missing-omp"),
    });
    expect(rows.map(r => [r.finding_id, r.verdict])).toEqual([["c1", "inconclusive"]]);
    const timings = await Bun.file(join(root, "out-enoent/verify/timings.json")).json();
    expect(timings.batches).toHaveLength(2);
    expect(timings.batches[0].ok).toBe(false);
    expect(timings.batches[1].ok).toBe(false);
  });

  test("aborted signal still rethrows instead of falling back", async () => {
    const root = await mkdtemp(join(tmpdir(), "verify-abort-"));
    dirs.push(root);
    await mkdir(join(root, "head"));
    await writeFile(join(root, "head/a.go"), "package a\nfunc A() {}\n");
    const candidates = [
      { id: "c1", title: "t c1", problem: "p", evidence: "func A() {}", file: "a.go", line: 2, severity: "HIGH", category: "correctness" },
    ] as unknown as Candidate[];
    await writeFile(join(root, "omp"), FAKE);
    await chmod(join(root, "omp"), 0o755);
    await mkdir(join(root, "out-abort/verify"), { recursive: true });
    const controller = new AbortController();
    const watcher = watch(join(root, "out-abort/verify"), (_event, filename) => {
      if (filename === "calls.log") controller.abort(new DOMException("cancelled", "AbortError"));
    });

    try {
      await expect(runPipelineVerify({
        candidates,
        headDir: join(root, "head"),
        outDir: join(root, "out-abort"),
        primary: { model: "fake/hang", thinking: null, runner: "omp" },
        fallbacks: [{ model: "fake/ok", thinking: null, runner: "omp" }],
        concurrency: 1,
        timeoutSec: 5,
        retries: 0,
        ompBin: join(root, "omp"),
        signal: controller.signal,
      })).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      watcher.close();
    }
  });
});
