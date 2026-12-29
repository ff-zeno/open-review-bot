import { describe, expect, test } from "bun:test";
import type { LaneConfig, LaneModel, RepoConfig } from "../lib/types.ts";
import { ensureStaticLane, routeLanes, staticManifestLane } from "./manifest.ts";

const LANE_MODEL: LaneModel = { model: "openai-codex/gpt-6-luna", thinking: "max" };

function lane(over: Partial<LaneConfig> & Pick<LaneConfig, "triggers">): LaneConfig {
  return { ...over };
}

function repo(over: Partial<RepoConfig> & { lanes: RepoConfig["lanes"] }): RepoConfig {
  return {
    name: "acme/demo",
    pack: "go",
    base_branches: ["main"],
    clone_url: "/tmp/demo",
    max_inline: 15,
    gitleaks_config: null,
    deny_paths: [],
    ...over,
  };
}

const goLane: LaneConfig = lane({ triggers: ["**/*.go"] });

describe("routeLanes", () => {
  test("skips lanes with no matching changed files", () => {
    const r = repo({
      lanes: {
        correctness: goLane,
        deploy: lane({ triggers: ["deployments/**"] }),
      },
    });
    const out = routeLanes(r, ["core/foo.go"], LANE_MODEL);
    expect(out.find(l => l.lane === "correctness")).toMatchObject({
      status: "run",
      agent: "lane-trusted",
      id: "correctness",
      model: LANE_MODEL.model,
      thinking: LANE_MODEL.thinking,
    });
    expect(out.find(l => l.lane === "deploy")).toMatchObject({
      status: "skipped",
      skip_reason: "no matching changed files",
    });
  });

  test("honors exclude so docs-kb skips markdown-only changes", () => {
    const r = repo({
      lanes: {
        "docs-kb": lane({ triggers: ["**"], exclude: ["docs/**", "**/*.md"] }),
      },
    });
    expect(routeLanes(r, ["README.md"], LANE_MODEL)[0]).toMatchObject({
      status: "skipped",
      skip_reason: "no matching changed files",
    });
    expect(routeLanes(r, ["pkg/a.go"], LANE_MODEL)[0]?.status).toBe("run");
  });

  test("exclude does not drop a file that only matches triggers", () => {
    const r = repo({
      lanes: {
        docs: lane({
          triggers: ["**/*.go"],
          exclude: ["**/*.md"],
        }),
      },
    });
    expect(routeLanes(r, ["a.go"], LANE_MODEL)[0]).toMatchObject({
      status: "run",
      matched_files: ["a.go"],
    });
  });
});

describe("static manifest lane", () => {
  test("id is static so validate.ts accepts static findings", () => {
    const staticLane = staticManifestLane();
    expect(staticLane.id).toBe("static");
    expect(staticLane.lane).toBe("static");
    expect(staticLane.status).toBe("skipped");
    expect(staticLane.skip_reason).toBe("deterministic static stage");
  });

  test("ensureStaticLane appends once", () => {
    const first = ensureStaticLane([]);
    expect(first).toHaveLength(1);
    expect(first[0]?.id).toBe("static");
    expect(ensureStaticLane(first)).toHaveLength(1);
  });

  test("skipped static checks replace the lane's skip reason without adding a lane", () => {
    const updated = ensureStaticLane(ensureStaticLane([]), ["tsc timed out", "eslint missing"]);
    expect(updated).toHaveLength(1);
    expect(updated[0]?.skip_reason).toBe("static checks skipped: tsc timed out; eslint missing");
  });
});
