import { describe, expect, test } from "bun:test";
import { GO_GENERATED_GLOBS } from "../packs/go.ts";
import { DEFAULT_LANES } from "./types.ts";
import { eligibilitySignature, laneEligibility } from "./eligibility.ts";

const saasLanes = {
  correctness: { triggers: ["**/*.go"] },
  security: { triggers: ["**/*.go", "**/handlers/**", "**/handler*/**", "services/auth/**", "billing/**"] },
  runtime: { triggers: ["**/*.go"] },
  contracts: { triggers: ["**/*.proto", "**/swagger*", "**/main.go", "deployments/**"] },
  "sql-data": { triggers: ["db/**", "**/*.sql", "reporting/**"] },
  deploy: { triggers: ["deployments/**"] },
  hygiene: { triggers: ["**/*.go"] },
  "other-code": {
    triggers: ["**/*.py", "**/*.sh", "**/*.bash", "**/*.js", "**/*.cjs", "**/*.mjs", "**/*.ts", "**/*.json", "**/*.yaml", "**/*.yml", "**/*.toml"],
    exclude: ["deployments/**", "**/*.md"],
  },
  tests: { triggers: ["**/*.go"] },
  "docs-kb": { triggers: ["**"], exclude: ["docs/**", "**/*.md"] },
};

const opts = { repo: { lanes: saasLanes }, packLanes: DEFAULT_LANES, generatedGlobs: GO_GENERATED_GLOBS };

function lanes(path: string): string[] {
  return [...laneEligibility(path, opts)].sort();
}

describe("eligibilitySignature", () => {
  test("sorts lanes and uses none for empty", () => {
    expect(eligibilitySignature(["other-code", "docs-kb"])).toBe("docs-kb+other-code");
    expect(eligibilitySignature([])).toBe("none");
  });
});

describe("laneEligibility", () => {
  test("kits-only YAML is other-code and docs-kb, never Go correctness", () => {
    expect(lanes(".tooling/kits/manifest.yaml")).toEqual(["docs-kb", "other-code"]);
    expect(lanes("pkg/util.go")).toEqual(["correctness", "docs-kb", "hygiene", "runtime", "security", "tests"]);
  });

  test("mixed same-directory files keep distinct signatures", () => {
    expect(eligibilitySignature(lanes("src/a.go"))).toBe("correctness+docs-kb+hygiene+runtime+security+tests");
    expect(eligibilitySignature(lanes("src/script.py"))).toBe("docs-kb+other-code");
  });

  test("generated, lockfile, and skip_globs files match no lane", () => {
    expect(lanes("api/foo.pb.go")).toEqual([]);
    expect(lanes("go.sum")).toEqual([]);
    expect([...laneEligibility("vendor/x.go", { ...opts, skipGlobs: ["**/vendor/**"] })]).toEqual([]);
  });

  test("without repo config every pack lane is eligible", () => {
    expect([...laneEligibility("src/a.go", { packLanes: DEFAULT_LANES })].sort()).toEqual([...DEFAULT_LANES].sort());
  });
});
