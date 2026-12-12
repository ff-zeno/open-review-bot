import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { ROOT } from "../lib/config.ts";
import type { RepoConfig } from "../lib/types.ts";
import { clusterFiles } from "./cluster.ts";
import { route } from "./index.ts";
import { lanesFor, loadRouteRules, loadRouteRulesFile, parseRouteRules, tagCluster } from "./rules.ts";
import { DEFAULT_LANES, type RouteFile, type RoutePlan, type RouteRules } from "./types.ts";

const LANES = [...DEFAULT_LANES];

function f(path: string, added = 30, removed = 0, patch?: string): RouteFile {
  const row: RouteFile = { path, added, removed };
  if (patch) row.patch = patch;
  return row;
}

async function rules(): Promise<RouteRules> {
  return loadRouteRulesFile(join(ROOT, "packs/go/route-rules.yml"));
}

function selected(plan: RoutePlan, id: string): {
  tags: string[];
  lanes: string[];
  frontier: boolean;
  decided_by: string;
  skipped: { lane: string; reason: string }[];
} {
  const c = plan.clusters.find(x => x.id === id);
  if (!c) throw new Error(`missing cluster ${id}`);
  return { tags: c.tags, lanes: c.lanes, frontier: c.frontier, decided_by: c.decided_by, skipped: c.skipped };
}

describe("parseRouteRules", () => {
  test("rejects invalid tag names", () => {
    expect(() => parseRouteRules({ tags: { Nope: { match: "any", globs: [] } } })).toThrow(/invalid tag/);
  });

  test("rejects lane_map tags not defined in tags", () => {
    expect(() => parseRouteRules({ tags: { auth: { match: "any", globs: [] } }, lane_map: { nope: ["security"] } })).toThrow(/unknown tag/);
  });

  test("loads react-ts pack route rules including api-client and styles-only", async () => {
    const r = await loadRouteRules({ name: "acme/example-web", pack: "react-ts" });
    expect(r.tags.map(t => t.name)).toContain("api-client");
    expect(r.tags.map(t => t.name)).toContain("styles-only");
    expect(r.lane_map["styles-only"]).toBeDefined();
  });

  test("loads repo YAML with all ten tags", async () => {
    const r = await rules();
    expect(r.min_confidence).toBe(0.6);
    expect(r.tags.map(t => t.name).sort()).toEqual([
      "auth",
      "concurrency",
      "deploy",
      "docs-only",
      "external-api",
      "money",
      "schema-proto",
      "secrets",
      "sql",
      "tests-only",
    ]);
  });
});

describe("tagCluster", () => {
  test("docs-only requires every file to match", async () => {
    const r = await rules();
    const docs = tagCluster(clusterFiles([f("docs/a.md"), f("docs/b.md")])[0]!, r);
    expect(docs.tags).toEqual(["docs-only"]);
    expect(docs.decided).toBe(true);
    const mixed = tagCluster(clusterFiles([f("pkg/a.go"), f("pkg/readme.md")])[0]!, r);
    expect(mixed.tags.includes("docs-only")).toBe(false);
  });

  test("tests-only requires every file to be a test", async () => {
    const r = await rules();
    const only = tagCluster(clusterFiles([f("pkg/a_test.go"), f("pkg/b_test.go")])[0]!, r);
    expect(only.tags).toEqual(["tests-only"]);
    const mixed = tagCluster(clusterFiles([f("pkg/a.go"), f("pkg/a_test.go")])[0]!, r);
    expect(mixed.tags.includes("tests-only")).toBe(false);
  });

  test("docs-only requires doc file types, not a docs/ directory", async () => {
    const r = await rules();
    const code = tagCluster(clusterFiles([f("docs/examples/main.go", 40)])[0]!, r);
    expect(code.tags.includes("docs-only")).toBe(false);
    const md = tagCluster(clusterFiles([f("docs/guide.md", 40)])[0]!, r);
    expect(md.tags).toEqual(["docs-only"]);
  });

  test("tests-only requires test files, not a tests/ directory", async () => {
    const r = await rules();
    const helper = tagCluster(clusterFiles([f("tests/helper.go", 40)])[0]!, r);
    expect(helper.tags.includes("tests-only")).toBe(false);
    const spec = tagCluster(clusterFiles([f("pkg/a_test.go", 40)])[0]!, r);
    expect(spec.tags).toEqual(["tests-only"]);
  });


  test("generated-only clusters are decided with no tags", async () => {
    const r = await rules();
    const hit = tagCluster(clusterFiles([f("api/foo.pb.go"), f("api/bar.pb.go")])[0]!, r);
    expect(hit.generated).toBe(true);
    expect(hit.decided).toBe(true);
    expect(hit.tags).toEqual([]);
  });

  test("untagged small diffs are tiny; large untagged are not decided", async () => {
    const r = await rules();
    const tiny = tagCluster(clusterFiles([f("pkg/util.go", 5, 2)])[0]!, r);
    expect(tiny.tiny).toBe(true);
    expect(tiny.decided).toBe(true);
    const big = tagCluster(clusterFiles([f("pkg/util.go", 40, 0)])[0]!, r);
    expect(big.decided).toBe(false);
    expect(big.tiny).toBe(false);
  });

  test("path globs tag sql, external-api, deploy, schema-proto", async () => {
    const r = await rules();
    expect(tagCluster(clusterFiles([f("reporting/internal/repository/x.go")])[0]!, r).tags).toContain("sql");
    expect(tagCluster(clusterFiles([f("integrations/providers/meta/client.go")])[0]!, r).tags).toContain("external-api");
    expect(tagCluster(clusterFiles([f("deployments/apps/api/values.yaml")])[0]!, r).tags).toContain("deploy");
    expect(tagCluster(clusterFiles([f("reporting/api/swagger.yaml")])[0]!, r).tags).toContain("schema-proto");
  });

  test("concurrency tags from patch text, not path", async () => {
    const r = await rules();
    const hit = tagCluster(
      clusterFiles([f("pkg/worker.go", 40, 0, "func run() {\n\tgo doWork()\n}\n")])[0]!,
      r,
    );
    expect(hit.tags).toContain("concurrency");
    const quiet = tagCluster(clusterFiles([f("pkg/worker.go", 40, 0, "func run() { return }\n")])[0]!, r);
    expect(quiet.tags.includes("concurrency")).toBe(false);
    const mod = tagCluster(clusterFiles([f("go.mod", 40, 0, "module x\ngo 1.23\n")])[0]!, r);
    expect(mod.tags.includes("concurrency")).toBe(false);
    const sh = tagCluster(clusterFiles([f("scripts/ci.sh", 40, 0, "go test ./...\n")])[0]!, r);
    expect(sh.tags.includes("concurrency")).toBe(false);
  });

  test("auth and secrets globs fire independently", async () => {
    const r = await rules();
    expect(tagCluster(clusterFiles([f("services/auth/login.go")])[0]!, r).tags).toContain("auth");
    expect(tagCluster(clusterFiles([f("core/security/token.go")])[0]!, r).tags).toContain("secrets");
  });
});

describe("lanesFor", () => {
  test("docs-only selects docs-kb and is not frontier", async () => {
    const r = await rules();
    const draft = clusterFiles([f("docs/a.md")])[0]!;
    const out = lanesFor(["docs-only"], draft, r, LANES);
    expect(out.lanes).toEqual(["docs-kb"]);
    expect(out.frontier).toBe(false);
  });

  test("tests-only keeps tests plus default code lanes", async () => {
    const r = await rules();
    const draft = clusterFiles([f("pkg/a_test.go")])[0]!;
    const out = lanesFor(["tests-only"], draft, r, LANES);
    expect(out.lanes).toEqual(["correctness", "hygiene", "other-code", "tests"]);
  });

  test("generated selects no lanes", async () => {
    const r = await rules();
    const draft = clusterFiles([f("api/foo.pb.go")])[0]!;
    expect(lanesFor([], draft, r, LANES, { generated: true }).lanes).toEqual([]);
  });

  test("tiny isolated selects tiny lanes plus tests", async () => {
    const r = await rules();
    const draft = clusterFiles([f("pkg/a.go", 3)])[0]!;
    expect(lanesFor([], draft, r, LANES, { tiny: true }).lanes).toEqual(["correctness", "other-code", "tests"]);
    const withTest = clusterFiles([f("pkg/a.go", 3), f("pkg/a_test.go", 2)])[0]!;
    expect(lanesFor([], withTest, r, LANES, { tiny: true }).lanes).toEqual(["correctness", "other-code", "tests"]);
  });

  test("auth is frontier; sql is not", async () => {
    const r = await rules();
    const auth = lanesFor(["auth"], clusterFiles([f("services/auth/x.go")])[0]!, r, LANES);
    expect(auth.frontier).toBe(true);
    expect(auth.lanes).toContain("security");
    const sql = lanesFor(["sql"], clusterFiles([f("reporting/x.go")])[0]!, r, LANES);
    expect(sql.frontier).toBe(false);
    expect(sql.lanes).toContain("sql-data");
  });

  test("drops lanes not in the caller set", async () => {
    const r = await rules();
    const draft = clusterFiles([f("docs/a.md")])[0]!;
    expect(lanesFor(["docs-only"], draft, r, ["correctness"]).lanes).toEqual([]);
  });
});

describe("route rules-only", () => {
  test("every skipped lane has a nonempty reason", async () => {
    const r = await rules();
    const plan = await route(
      { files: [f("docs/a.md", 40), f("pkg/a.go", 40)], lanes: LANES },
      { rules: r, decide: "none" },
    );
    for (const c of plan.clusters) {
      const skipped = new Set(c.skipped.map(s => s.lane));
      for (const lane of LANES) {
        if (c.lanes.includes(lane)) expect(skipped.has(lane)).toBe(false);
        else expect(skipped.has(lane)).toBe(true);
      }
      expect(c.skipped.every(s => s.reason.length > 0)).toBe(true);
    }
  });

  test("docs-only cluster skips runtime; untagged large cluster falls back to all lanes", async () => {
    const r = await rules();
    const plan = await route(
      { files: [f("docs/a.md", 40), f("pkg/util.go", 40)], lanes: LANES },
      { rules: r, decide: "none" },
    );
    const docs = selected(plan, "docs");
    expect(docs.decided_by).toBe("rules");
    expect(docs.lanes).toEqual(["docs-kb"]);
    expect(docs.lanes.includes("runtime")).toBe(false);
    const code = selected(plan, "pkg");
    expect(code.decided_by).toBe("fallback-all");
    expect(code.lanes).toEqual(LANES);
    expect(code.skipped).toEqual([]);
  });
});

describe("skip policy", () => {
  test("tests runs on non-test logic and skips only docs-only", async () => {
    const r = await rules();
    const config = lanesFor(["sql"], clusterFiles([f("pkg/config/guard.go", 40)])[0]!, r, LANES);
    expect(config.lanes).toContain("tests");
    const docs = lanesFor(["docs-only"], clusterFiles([f("docs/a.md", 40)])[0]!, r, LANES);
    expect(docs.lanes.includes("tests")).toBe(false);
    const generated = lanesFor([], clusterFiles([f("api/foo.pb.go")])[0]!, r, LANES, { generated: true });
    expect(generated.lanes.includes("tests")).toBe(false);
  });

  test("docs-kb runs on public surface and skips internal-only and tests-only", async () => {
    const r = await rules();
    const handler = lanesFor(["sql"], clusterFiles([f("pkg/api/handler.go", 40)])[0]!, r, LANES);
    expect(handler.lanes).toContain("docs-kb");
    const proto = lanesFor(["schema-proto"], clusterFiles([f("api/v1/x.proto", 40)])[0]!, r, LANES);
    expect(proto.lanes).toContain("docs-kb");
    const sh = lanesFor(["deploy"], clusterFiles([f("scripts/setup.sh", 40)])[0]!, r, LANES);
    expect(sh.lanes).toContain("docs-kb");
    const exported = lanesFor(
      ["concurrency"],
      clusterFiles([f("pkg/worker.go", 40, 0, "+func Public() {}\n")])[0]!,
      r,
      LANES,
    );
    expect(exported.lanes).toContain("docs-kb");
    const internal = lanesFor(
      ["concurrency"],
      clusterFiles([f("pkg/internal/helper.go", 40, 0, "func hidden() {}\n")])[0]!,
      r,
      LANES,
    );
    expect(internal.lanes.includes("docs-kb")).toBe(false);
    const testsOnly = lanesFor(["tests-only"], clusterFiles([f("pkg/a_test.go", 40)])[0]!, r, LANES);
    expect(testsOnly.lanes.includes("docs-kb")).toBe(false);
  });

  test("security runs on code when unsure and skips docs-only and tests-only", async () => {
    const r = await rules();
    const app = lanesFor(["sql"], clusterFiles([f("pkg/app/app.go", 40)])[0]!, r, LANES);
    expect(app.lanes).toContain("security");
    const worker = lanesFor(["concurrency"], clusterFiles([f("pkg/worker.go", 40)])[0]!, r, LANES);
    expect(worker.lanes).toContain("security");
    const docs = lanesFor(["docs-only"], clusterFiles([f("docs/a.md", 40)])[0]!, r, LANES);
    expect(docs.lanes.includes("security")).toBe(false);
    const testsOnly = lanesFor(["tests-only"], clusterFiles([f("pkg/a_test.go", 40)])[0]!, r, LANES);
    expect(testsOnly.lanes.includes("security")).toBe(false);
    const tiny = lanesFor([], clusterFiles([f("pkg/a.go", 3)])[0]!, r, LANES, { tiny: true });
    expect(tiny.lanes.includes("security")).toBe(false);
  });
});


describe("per-file eligibility routing", () => {
  const saas: RepoConfig = {
    name: "acme/example-go",
    pack: "go",
    base_branches: ["main", "develop"],
    clone_url: "https://github.com/acme/example-go.git",
    max_inline: 15,
    gitleaks_config: null,
    deny_paths: [],
    lanes: {
      correctness: { triggers: ["**/*.go"] },
      security: { triggers: ["**/*.go", "**/handlers/**"] },
      runtime: { triggers: ["**/*.go"] },
      contracts: { triggers: ["**/*.proto", "**/swagger*", "**/main.go", "deployments/**"] },
      "sql-data": { triggers: ["db/**", "**/*.sql"] },
      deploy: { triggers: ["deployments/**"] },
      hygiene: { triggers: ["**/*.go"] },
      "other-code": { triggers: ["**/*.py", "**/*.sh", "**/*.js", "**/*.ts", "**/*.json", "**/*.yaml", "**/*.yml", "**/*.toml"], exclude: ["deployments/**", "**/*.md"] },
      tests: { triggers: ["**/*.go"] },
      "docs-kb": { triggers: ["**"], exclude: ["docs/**", "**/*.md"] },
    },
  };

  test("mixed Go and Python in one directory split; sibling Python does not pull other-code onto Go", async () => {
    const r = await loadRouteRules(saas);
    const plan = await route(
      { files: [f("src/a.go", 40), f("src/script.py", 40)], lanes: LANES },
      { rules: r, decide: "none", repo: saas },
    );
    const ids = plan.clusters.map(c => c.id).sort();
    expect(ids).toEqual(["src~correctness+docs-kb+hygiene+runtime+security+tests", "src~docs-kb+other-code"]);
    const go = plan.clusters.find(c => c.files.includes("src/a.go"))!;
    const py = plan.clusters.find(c => c.files.includes("src/script.py"))!;
    expect(go.lanes).toEqual(["correctness", "security", "runtime", "hygiene", "tests", "docs-kb"]);
    expect(go.lanes).not.toContain("other-code");
    expect(py.lanes).toEqual(["other-code", "docs-kb"]);
    expect(py.lanes).not.toContain("correctness");
    expect(go.skipped.find(s => s.lane === "other-code")?.reason).toBe("no eligible files");
  });

  test("kits-only YAML stays one cluster without a signature suffix", async () => {
    const r = await loadRouteRules(saas);
    const plan = await route(
      { files: [f(".kits/manifest.yaml", 40)], lanes: LANES },
      { rules: r, decide: "none", repo: saas },
    );
    expect(plan.clusters.map(c => c.id)).toEqual([".kits"]);
    expect(plan.clusters[0]!.lanes).toEqual(["other-code", "docs-kb"]);
    expect(plan.clusters[0]!.lanes).not.toContain("correctness");
  });

  test("tiny kits-only Python still gets other-code", async () => {
    const r = await loadRouteRules(saas);
    const plan = await route(
      { files: [f(".kits/hook.py", 5)], lanes: LANES },
      { rules: r, decide: "none", repo: saas },
    );
    expect(plan.clusters.map(c => c.id)).toEqual([".kits"]);
    expect(plan.clusters[0]!.lanes).toContain("other-code");
    expect(plan.clusters[0]!.lanes).not.toContain("correctness");
  });
});

