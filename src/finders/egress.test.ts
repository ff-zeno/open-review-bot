import { describe, expect, test } from "bun:test";
import type { StageRouting } from "../lib/types.ts";
import { planFinderJobs, planFrontierPasses } from "./egress.ts";
import type { BuildPacketsResult, ClusterPayload, FinderPass, Packet } from "./types.ts";

const MODELS = [
  { model: "deepinfra-flux/deepseek-ai/DeepSeek-V4.1-Flash-1017", thinking: "low" as const },
  { model: "openrouter-flux/z-ai/glm-5.3-flash", thinking: "low" as const },
];
const HAIKU = { model: "anthropic/claude-haiku-5-5", thinking: "xhigh" as const };

function packet(id: string, files: string[]): Packet {
  const cluster: ClusterPayload = {
    id: "c0",
    files,
    lanes: ["correctness", "security"],
    tags: [],
    tokens: 1,
    compressed: { total_tokens: 1, dropped: [], files: files.map(path => ({ path, status: "modified", risk: 1, tokens: 1, patch: "+x" })) },
    relmap: {},
    hints: [],
  };
  return { id, clusters: [cluster], tokens: 1, lanes: ["correctness", "security"] };
}

function pass(packet_id: string, lane: string): FinderPass {
  return { packet_id, lane, cluster_ids: ["c0"] };
}

const stages: Pick<StageRouting["finders"], "models" | "extra_models"> = {
  models: MODELS,
  extra_models: [HAIKU],
};

describe("planFinderJobs", () => {
  test("every packet runs models and Haiku", () => {
    const pkt = packet("p0", ["pkg/a.go"]);
    const jobs = planFinderJobs({
      packets: [pkt],
      passes: [pass("p0", "correctness"), pass("p0", "security")],
      stages,
    });
    expect(jobs.map(j => [j.pass.lane, j.set, j.pick.model])).toEqual([
      ["correctness", "models", MODELS[0]!.model],
      ["security", "models", MODELS[0]!.model],
      ["correctness", "models", MODELS[1]!.model],
      ["security", "models", MODELS[1]!.model],
      ["correctness", "extra_models", HAIKU.model],
      ["security", "extra_models", HAIKU.model],
    ]);
    expect(jobs.filter(j => j.set === "models").every(j => j.reason === "models")).toBe(true);
    expect(jobs.filter(j => j.set === "extra_models").every(j => j.reason === "extra_models")).toBe(true);
    expect(jobs.every(j => j.packet.clusters[0]!.files.includes("pkg/a.go"))).toBe(true);
  });

  test("denied paths still ride the same model sets", () => {
    const auth = packet("auth", ["internal/auth/token.go", "pkg/ok.go"]);
    const jobs = planFinderJobs({
      packets: [auth],
      passes: [pass("auth", "correctness")],
      stages,
    });
    expect(jobs.filter(j => j.set === "models").map(j => j.pick.model)).toEqual(MODELS.map(m => m.model));
    expect(jobs.find(j => j.set === "extra_models")?.pick.model).toBe(HAIKU.model);
    expect(jobs[0]!.packet.clusters[0]!.files).toEqual(["internal/auth/token.go", "pkg/ok.go"]);
  });

  test("large ensemble keeps Haiku on correctness and security only", () => {
    const pkt = packet("p0", ["pkg/a.go"]);
    const jobs = planFinderJobs({
      packets: [pkt],
      passes: [pass("p0", "correctness"), pass("p0", "runtime"), pass("p0", "security")],
      stages,
      ensemble: "large",
    });
    expect(jobs.filter(j => j.set === "models").map(j => j.pass.lane)).toEqual([
      "correctness", "runtime", "security", "correctness", "runtime", "security",
    ]);
    expect(jobs.filter(j => j.set === "extra_models").map(j => j.pass.lane)).toEqual(["correctness", "security"]);
  });
});

describe("planFrontierPasses", () => {
  test.each(["large", "standard"] as const)("%s ensemble caps frontier packets at 4, preferring sensitive paths", ensemble => {
    const packets = Array.from({ length: 6 }, (_, i) => packet(`p${i}`, i === 0 ? ["auth/a.go"] : [`pkg${i}/a.go`]));
    const passes: FinderPass[] = packets.map(p => pass(p.id, "correctness"));
    const built: BuildPacketsResult = {
      packets: packets.map((p, i) => ({
        ...p,
        clusters: [{ ...p.clusters[0]!, id: `c${i}` }],
      })),
      passes: passes.map((p, i) => ({ ...p, cluster_ids: [`c${i}`] })),
      plan: {
        clusters: packets.map((p, i) => ({
          id: `c${i}`,
          files: p.clusters[0]!.files,
          lanes: ["correctness"],
          tags: [],
          critical_finder: true,
          decided_by: "rules" as const,
          skipped: [],
          frontier: false,
        })),
      },
    };
    const frontier = planFrontierPasses({
      built,
      ensemble,
      cap: 4,
      sensitivePaths: ["auth/**"],
    });
    expect(new Set(frontier.map(p => p.packet_id)).size).toBe(4);
    expect(frontier.some(p => p.packet_id === "p0")).toBe(true);
  });

  test("release skips runtime frontier passes", () => {
    const pkt = packet("p0", ["pkg/a.go"]);
    const built: BuildPacketsResult = {
      packets: [pkt],
      passes: [pass("p0", "runtime"), pass("p0", "correctness")],
      plan: { clusters: [{ id: "c0", files: ["pkg/a.go"], lanes: ["runtime", "correctness"], tags: [], critical_finder: true, decided_by: "rules", skipped: [], frontier: false }] },
    };
    const frontier = planFrontierPasses({ built, ensemble: "large", isRelease: true, cap: 4 });
    expect(frontier.map(p => p.lane)).toEqual(["correctness"]);
  });

  test("frontier never selects local-coverage packets", () => {
    const cross = packet("p0", ["auth/a.go"]);
    const local: Packet = {
      ...packet("p0-local", ["auth/a.go"]),
      lanes: ["hygiene"],
      clusters: [{ ...packet("p0-local", ["auth/a.go"]).clusters[0]!, lanes: ["hygiene"] }],
    };
    const built: BuildPacketsResult = {
      packets: [cross, local],
      passes: [pass("p0", "correctness"), pass("p0-local", "hygiene")],
      plan: {
        clusters: [{
          id: "c0",
          files: ["auth/a.go"],
          lanes: ["correctness", "hygiene"],
          tags: [],
          critical_finder: true,
          decided_by: "rules",
          skipped: [],
          frontier: false,
        }],
      },
    };
    expect(planFrontierPasses({ built, ensemble: "large", cap: 4 }).map(p => p.packet_id)).toEqual(["p0"]);
  });
});
