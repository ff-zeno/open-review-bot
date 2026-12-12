import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateManifest } from "../lib/schema.ts";
import type { LlmCall } from "../llm/client.ts";
import { findersCommand } from "./command.ts";
import type { ClusterPayload, FinderPass, Packet } from "./types.ts";

describe("findersCommand", () => {
  test("help is success; missing args and unknown subcommand are usage errors", async () => {
    expect(await findersCommand(["-h"])).toBe(0);
    expect(await findersCommand([])).toBe(2);
    expect(await findersCommand(["nope"])).toBe(2);
    expect(await findersCommand(["packets"])).toBe(2);
  });
});

// Stand-in for the model call: records how many passes are in flight, sleeps (longer for `slow` packets so
// completion order differs from input order), then answers with one finding naming its pass. `fail` makes every
// call a provider error, proving a resumed run calls nothing. The sleep is short real time: concurrency is only
// observable as overlapping calls.
function fakeCall(state: { inflight: number; peaks: number[]; slow?: string; fail?: boolean }): LlmCall {
  return async req => {
    const now = Date.now();
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const base = { provider: "fake", model: "m", timedOut: false, stalled: false, usage, startedAt: now, completedAt: now };
    if (state.fail) return { ...base, text: "", stopReason: "error", errorMessage: "fake outage" };
    const [, packetId, lane] = req.prompt.suffix.match(/Review packet (\S+) for the (\S+) lane/)!;
    const stem = `${packetId}~${lane}`;
    state.inflight++;
    state.peaks.push(state.inflight);
    await Bun.sleep(stem.startsWith(state.slow ?? "-") ? 90 : 30);
    state.inflight--;
    const text = JSON.stringify({ findings: [{ file: `pkg/${stem}.go`, line: 1, severity: "HIGH", title: stem, problem: "p", evidence: "e" }] });
    return { ...base, text, stopReason: "stop", completedAt: Date.now() };
  };
}

function cluster(id: string): ClusterPayload {
  return {
    id,
    files: [`pkg/${id}.go`],
    lanes: ["correctness", "security"],
    tags: [],
    tokens: 1,
    compressed: { files: [], dropped: [], total_tokens: 1 },
    relmap: {},
    hints: [],
  };
}

type RunDir = { files: Record<string, unknown>; laneIds: string[]; titles: Record<string, string[]> };

/** Run dir contents minus the two wall-clock fields (created_at, wall_ms). */
function readRunDir(dir: string): RunDir {
  const strip = (k: string, v: unknown) => (k === "created_at" || k === "wall_ms" ? undefined : v);
  const manifest: { lanes: { id: string }[] } = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"), strip);
  const files: Record<string, unknown> = { "manifest.json": manifest };
  const titles: Record<string, string[]> = {};
  for (const f of readdirSync(join(dir, "raw")).sort()) {
    const raw: { result: { findings: { title: string }[] } } = JSON.parse(readFileSync(join(dir, "raw", f), "utf8"), strip);
    files[`raw/${f}`] = raw;
    titles[f] = raw.result.findings.map(x => x.title);
  }
  return { files, laneIds: manifest.lanes.map(l => l.id), titles };
}

describe("finders run", () => {
  test("runs passes concurrently up to --concurrency, writes completion-order-independent output, resumes, and locks the run dir", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "finders-cmd-"));
    try {
      const state: { inflight: number; peaks: number[]; slow?: string; fail?: boolean } = { inflight: 0, peaks: [] };
      const call = fakeCall(state);
      const packets: Packet[] = ["p0", "p1", "p2"].map(id => ({
        id,
        clusters: [cluster(`c-${id}`)],
        tokens: 1,
        lanes: ["correctness", "security"],
      }));
      const passes: FinderPass[] = packets.flatMap(p =>
        ["correctness", "security"].map(lane => ({ packet_id: p.id, lane, cluster_ids: [`c-${p.id}`] })),
      );
      const packetsPath = join(tmp, "packets.json");
      writeFileSync(packetsPath, JSON.stringify({ packets, passes, diff: "" }));
      const base = ["run", "--packets", packetsPath, "--model", "fake/m", "--concurrency", "3"];
      const run = (out: string) =>
        findersCommand([...base, "--pr", "1643", "--repo", "acme/example-go-service", "--out", out], call);

      // No --pr: refused before any pass is called.
      expect(await findersCommand([...base, "--out", join(tmp, "nopr")], call)).toBe(2);
      expect(state.peaks).toHaveLength(0);

      // Run A: p0 passes finish last. Run B: p2 passes finish last.
      state.slow = "p0";
      expect(await run(join(tmp, "a"))).toBe(0);
      // The run dir is consolidate's input: its manifest must pass the same validation consolidate applies.
      const manifest = await validateManifest(JSON.parse(readFileSync(join(tmp, "a", "manifest.json"), "utf8")));
      expect(manifest.ok ? [manifest.value.pr, manifest.value.repo] : manifest.errors).toEqual([1643, "acme/example-go-service"]);
      expect(state.peaks).toHaveLength(6);
      expect(Math.max(...state.peaks)).toBe(3);

      state.slow = "p2";
      expect(await run(join(tmp, "b"))).toBe(0);
      const a = readRunDir(join(tmp, "a"));
      expect(readRunDir(join(tmp, "b")).files).toEqual(a.files);
      expect(a.laneIds).toEqual(["correctness", "security", "correctness#2", "security#2", "correctness#3", "security#3"]);
      expect(a.titles["correctness-2.json"]).toEqual(["p1~correctness"]);

      // Resume: every pass is already in a/work, so a run whose model always fails still reproduces the output.
      state.fail = true;
      expect(await run(join(tmp, "a"))).toBe(0);
      expect(readRunDir(join(tmp, "a")).files).toEqual(a.files);

      // A live PID holding the lock blocks a second runner; a dead holder's lock is taken over.
      writeFileSync(join(tmp, "a", ".lock"), `${process.pid}\n`);
      expect(await run(join(tmp, "a"))).toBe(1);
      writeFileSync(join(tmp, "a", ".lock"), "2147483646\n");
      expect(await run(join(tmp, "a"))).toBe(0);
      expect(existsSync(join(tmp, "a", ".lock"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("rejects unknown --lanes names and a pass whose packet is missing", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "finders-lanes-"));
    try {
      const packetsPath = join(tmp, "packets.json");
      writeFileSync(packetsPath, JSON.stringify({ packets: [], passes: [] }));
      const base = ["run", "--packets", packetsPath, "--model", "fake/m", "--out", join(tmp, "out")];
      expect(await findersCommand([...base, "--lanes", "corectness"])).not.toBe(0);
      writeFileSync(
        packetsPath,
        JSON.stringify({
          packets: [],
          passes: [{ packet_id: "missing", lane: "correctness", cluster_ids: ["c"] }],
        }),
      );
      expect(
        await findersCommand([...base, "--pr", "1643", "--repo", "acme/example-go-service"]),
      ).not.toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
