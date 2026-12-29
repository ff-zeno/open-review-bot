import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compressDiff, estimateTokens } from "../compress/compress.ts";
import type { RelatedMap, RelatedSymbol } from "../context/types.ts";
import type { Candidate } from "../lib/types.ts";
import type { RouteCluster } from "../route/types.ts";
import {
  binPack,
  binPackByService,
  buildPackets,
  clusterPayload,
  hintsFor,
  mulberry32,
  passesFor,
  shufflePacket,
  trimRelmap,
} from "./packets.ts";
import { renderPacket } from "./render.ts";
import { DATA_FILE_KEEP_CHANGED_LINES, type ClusterPayload, type Packet } from "./types.ts";

function cluster(over: Partial<RouteCluster> & Pick<RouteCluster, "id" | "files" | "lanes">): RouteCluster {
  return {
    tags: [],
    frontier: false,
    decided_by: "rules",
    skipped: [],
    ...over,
  };
}

function payload(id: string, tokens: number, lanes: string[]): ClusterPayload {
  return {
    id,
    files: [`${id}.go`],
    lanes,
    tags: [],
    tokens,
    compressed: { files: [], dropped: [], total_tokens: tokens },
    relmap: {},
    hints: [],
  };
}

function cand(file: string, origin: string): Candidate {
  return {
    id: origin,
    severity: "HIGH",
    category: "security",
    confidence: "medium",
    file,
    line: 10,
    title: "hint",
    problem: "p",
    evidence: "ev",
    fix: "f",
    agent_prompt: "a",
    source: "static",
    lane: "static",
    origin,
  };
}

function fileDiff(path: string, added: string): string {
  return `diff --git a/${path} b/${path}\nindex 111..222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,2 @@\n keep\n+${added}\n`;
}

function snip(file: string, line: number, size: number): RelatedSymbol["snippets"][number] {
  return { loc: { file, line }, text: `// ${file}:${line}\n${"x".repeat(size)}` };
}

function sym(symbol: string, snippets: RelatedSymbol["snippets"]): RelatedSymbol {
  return { symbol, kind: "func", callers: [], callees: [], snippets };
}

function snippetLocs(map: RelatedMap): string[] {
  return Object.values(map).flatMap(syms => syms.flatMap(s => s.snippets.map(sn => `${sn.loc.file}:${sn.loc.line}`)));
}

/** pkg/a.go changed; each symbol has two snippets in round-robin order. */
function rankedMap(): RelatedMap {
  return {
    "pkg/a.go": [
      sym("A", [snip("pkg/a.go", 1, 400), snip("other/x.go", 2, 400)]),
      sym("B", [snip("pkg/b.go", 3, 400), snip("pkg/a.go", 4, 400)]),
    ],
  };
}

function tokensOf(map: RelatedMap): number {
  return estimateTokens(JSON.stringify(map));
}

describe("hintsFor", () => {
  test("keeps only files in the cluster", () => {
    const hints = hintsFor(["pkg/a.go"], [cand("pkg/a.go", "opengrep:x"), cand("pkg/b.go", "opengrep:y")]);
    expect(hints.map(h => h.origin)).toEqual(["opengrep:x"]);
  });
});

describe("binPack", () => {
  test("packs small clusters under the budget and isolates an oversized one", () => {
    const packets = binPack(
      [payload("tiny-a", 10, ["correctness"]), payload("huge", 100, ["security"]), payload("tiny-b", 15, ["correctness"])],
      40,
    );
    expect(packets).toHaveLength(2);
    const huge = packets.find(p => p.clusters.some(c => c.id === "huge"))!;
    expect(huge.clusters.map(c => c.id)).toEqual(["huge"]);
    const rest = packets.find(p => p !== huge)!;
    expect(rest.clusters.map(c => c.id).sort()).toEqual(["tiny-a", "tiny-b"]);
    expect(rest.tokens).toBe(25);
  });

  test("packet lanes are the union, in FINDER_LANES order", () => {
    const [p] = binPack(
      [payload("a", 1, ["tests", "correctness"]), payload("b", 1, ["security"])],
      100,
    );
    expect(p!.lanes).toEqual(["correctness", "security", "tests"]);
  });

  test("ordinary packing may mix two services under the budget", () => {
    const mixed = binPack(
      [
        { ...payload("api", 10, ["correctness"]), files: ["api/a.go"] },
        { ...payload("web", 10, ["correctness"]), files: ["web/b.go"] },
      ],
      40,
    );
    expect(mixed).toHaveLength(1);
    expect(mixed[0]!.clusters.map(c => c.id).sort()).toEqual(["api", "web"]);
  });
});

describe("binPackByService", () => {
  test("large packing keeps one top-level service per packet", () => {
    const packets = binPackByService(
      [
        { ...payload("api", 10, ["correctness"]), files: ["api/a.go"] },
        { ...payload("web", 10, ["correctness"]), files: ["web/b.go"] },
        { ...payload("docs", 5, ["docs-kb"]), files: ["docs/readme.md"] },
      ],
      40,
      ["docs"],
    );
    expect(packets.map(p => p.clusters.map(c => c.id))).toEqual([["api"], ["web"], ["docs"]]);
  });
});

describe("passesFor", () => {
  test("one pass per kept lane per packet, only clusters that kept that lane", () => {
    const packets: Packet[] = [
      {
        id: "p0",
        tokens: 3,
        lanes: ["correctness", "security"],
        clusters: [
          payload("a", 1, ["correctness"]),
          payload("b", 2, ["correctness", "security"]),
        ],
      },
    ];
    expect(passesFor(packets)).toEqual([
      { packet_id: "p0", lane: "correctness", cluster_ids: ["a", "b"] },
      { packet_id: "p0", lane: "security", cluster_ids: ["b"] },
    ]);
  });
});

describe("shufflePacket", () => {
  test("seeded shuffle changes file order and is repeatable", () => {
    const base: Packet = {
      id: "p0",
      tokens: 3,
      lanes: ["correctness"],
      clusters: [
        {
          ...payload("c1", 1, ["correctness"]),
          compressed: {
            total_tokens: 1,
            dropped: [],
            files: [
              { path: "a.go", status: "modified", risk: 1, tokens: 1, patch: "A" },
              { path: "b.go", status: "modified", risk: 1, tokens: 1, patch: "B" },
              { path: "c.go", status: "modified", risk: 1, tokens: 1, patch: "C" },
            ],
          },
        },
      ],
    };
    const once = shufflePacket(base, mulberry32(7));
    const again = shufflePacket(base, mulberry32(7));
    expect(once.clusters[0]!.compressed.files.map(f => f.path)).toEqual(
      again.clusters[0]!.compressed.files.map(f => f.path),
    );
    expect(new Set(once.clusters[0]!.compressed.files.map(f => f.path))).toEqual(
      new Set(["a.go", "b.go", "c.go"]),
    );
  });
});

describe("trimRelmap", () => {
  test("returns the map unchanged when it fits", () => {
    const map = rankedMap();
    expect(trimRelmap(map, tokensOf(map))).toEqual(map);
  });

  test("drops later round-robin snippets first, farther code first among equals", () => {
    const map = rankedMap();
    // Rank 1 holds other/x.go:2 (other directory) and pkg/a.go:4 (changed file): the far one goes first.
    const minusFar: RelatedMap = {
      "pkg/a.go": [sym("A", [snip("pkg/a.go", 1, 400)]), sym("B", [snip("pkg/b.go", 3, 400), snip("pkg/a.go", 4, 400)])],
    };
    expect(snippetLocs(trimRelmap(map, tokensOf(minusFar)))).toEqual(["pkg/a.go:1", "pkg/b.go:3", "pkg/a.go:4"]);
    const rank0: RelatedMap = {
      "pkg/a.go": [sym("A", [snip("pkg/a.go", 1, 400)]), sym("B", [snip("pkg/b.go", 3, 400)])],
    };
    expect(snippetLocs(trimRelmap(map, tokensOf(rank0)))).toEqual(["pkg/a.go:1", "pkg/b.go:3"]);
    // Within rank 0, pkg/b.go:3 (same directory) is farther than pkg/a.go:1 (changed file).
    const one: RelatedMap = { "pkg/a.go": [sym("A", [snip("pkg/a.go", 1, 400)]), sym("B", [])] };
    expect(snippetLocs(trimRelmap(map, tokensOf(one)))).toEqual(["pkg/a.go:1"]);
  });

  test("drops symbols, then files, when bare symbols do not fit", () => {
    const map: RelatedMap = { "a.go": [sym("A", []), sym("B", [])], "b.go": [sym("C", [snip("c.go", 1, 100)])] };
    expect(trimRelmap(map, tokensOf({ "a.go": [sym("A", []), sym("B", [])], "b.go": [] }))).toEqual({
      "a.go": [sym("A", []), sym("B", [])],
      "b.go": [],
    });
    expect(trimRelmap(map, tokensOf({ "a.go": [sym("A", [])] }))).toEqual({ "a.go": [sym("A", [])] });
    expect(trimRelmap(map, 0)).toEqual({});
  });
});

describe("clusterPayload", () => {
  test("compresses only the cluster's files and attaches matching hints", () => {
    const diff = fileDiff("pkg/a.go", "alpha") + fileDiff("pkg/b.go", "beta");
    const p = clusterPayload(
      cluster({ id: "pkg", files: ["pkg/a.go"], lanes: ["correctness"] }),
      diff,
      {},
      [cand("pkg/a.go", "opengrep:x"), cand("other.go", "opengrep:y")],
      { tokenBudget: 40_000 },
    );
    expect(p).not.toBeNull();
    expect(p!.compressed.files.map(f => f.path)).toEqual(["pkg/a.go"]);
    expect(p!.hints.map(h => h.origin)).toEqual(["opengrep:x"]);
    expect(p!.tokens).toBeGreaterThan(0);
  });

  test("returns null when the cluster has no kept diff, hints, or related symbols", () => {
    const p = clusterPayload(
      cluster({ id: "empty", files: ["missing.go"], lanes: ["docs-kb"] }),
      fileDiff("other.go", "x"),
      {},
      [],
      { tokenBudget: 40_000 },
    );
    expect(p).toBeNull();
  });

  test("trims the related-code map into the cluster budget and keeps the diff whole", () => {
    const diff = fileDiff("pkg/a.go", "alpha") + fileDiff("pkg/b.go", "beta");
    const relmap: RelatedMap = {
      "pkg/a.go": [sym("A", Array.from({ length: 40 }, (_, i) => snip("pkg/c.go", i + 1, 2_000)))],
      "pkg/b.go": [sym("B", Array.from({ length: 40 }, (_, i) => snip("pkg/d.go", i + 1, 2_000)))],
    };
    expect(tokensOf(relmap)).toBeGreaterThan(30_000);
    const budget = 8_000;
    const p = clusterPayload(cluster({ id: "pkg", files: ["pkg/a.go", "pkg/b.go"], lanes: ["correctness"] }), diff, relmap, [], {
      tokenBudget: budget,
    });
    expect(p!.tokens).toBeLessThanOrEqual(budget);
    expect(p!.compressed).toEqual(compressDiff(diff, { tokenBudget: budget }));
    expect(p!.compressed.files.map(f => f.path).sort()).toEqual(["pkg/a.go", "pkg/b.go"]);
    const kept = snippetLocs(p!.relmap).length;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(80);
    // Round-robin rank: both symbols keep the same prefix depth (±1).
    const a = p!.relmap["pkg/a.go"]![0]!.snippets.length;
    const b = p!.relmap["pkg/b.go"]![0]!.snippets.length;
    expect(Math.abs(a - b)).toBeLessThanOrEqual(1);
  });

  test("relmapFraction caps related code to a share of the cluster budget", () => {
    const diff = fileDiff("pkg/a.go", "alpha");
    const relmap: RelatedMap = {
      "pkg/a.go": [sym("A", Array.from({ length: 40 }, (_, i) => snip("pkg/c.go", i + 1, 2_000)))],
    };
    const budget = 20_000;
    const full = clusterPayload(cluster({ id: "pkg", files: ["pkg/a.go"], lanes: ["correctness"] }), diff, relmap, [], { tokenBudget: budget });
    const capped = clusterPayload(cluster({ id: "pkg", files: ["pkg/a.go"], lanes: ["correctness"] }), diff, relmap, [], { tokenBudget: budget, relmapFraction: 0.3 });
    expect(estimateTokens(JSON.stringify(capped!.relmap))).toBeLessThanOrEqual(Math.floor(budget * 0.3));
    expect(estimateTokens(JSON.stringify(capped!.relmap))).toBeLessThan(estimateTokens(JSON.stringify(full!.relmap)));
  });

  test("trims oversized JSON data files unless a protected lane is eligible", () => {
    const n = DATA_FILE_KEEP_CHANGED_LINES + 21;
    const body = Array.from({ length: n }, (_, i) => `+"k${i}": ${i}`).join("\n");
    const diff = `diff --git a/src/data.json b/src/data.json\nindex 111..222 100644\n--- a/src/data.json\n+++ b/src/data.json\n@@ -0,0 +1,${n} @@\n${body}\n`;
    const trimmed = clusterPayload(
      cluster({ id: "src", files: ["src/data.json"], lanes: ["other-code"], eligible: ["other-code"] }),
      diff, {}, [], { tokenBudget: 40_000 },
    );
    expect(trimmed).not.toBeNull();
    expect(trimmed!.eligible).toEqual(["other-code"]);
    const patch = trimmed!.compressed.files[0]!.patch;
    expect(patch).toContain("trimmed");
    let kept = 0;
    for (const line of patch.split("\n")) {
      if (line.startsWith("+++") || line.startsWith("---")) continue;
      if (line.startsWith("+") || line.startsWith("-")) kept++;
    }
    expect(kept).toBe(DATA_FILE_KEEP_CHANGED_LINES);
    const deploy = clusterPayload(
      cluster({ id: "deploy", files: ["src/data.json"], lanes: ["deploy"], eligible: ["deploy"] }),
      diff, {}, [], { tokenBudget: 40_000 },
    );
    expect(deploy!.compressed.files[0]!.patch).not.toContain("trimmed");
  });
});

describe("buildPackets", () => {
  test("routes, packs, and emits passes only for kept lanes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "finders-"));
    try {
      mkdirSync(join(dir, "pkg"));
      writeFileSync(join(dir, "pkg", "a.go"), "package pkg\n");
      const diff = fileDiff("pkg/a.go", "return 1") + fileDiff("README.md", "docs");
      const built = await buildPackets({
        diff,
        headTree: dir,
        clusterBudget: 40_000,
        packetBudget: 60_000,
        staticCandidates: [cand("pkg/a.go", "opengrep:x")],
        plan: {
          clusters: [
            cluster({ id: "pkg", files: ["pkg/a.go"], lanes: ["correctness", "security"], tags: ["sql"] }),
            cluster({ id: "docs", files: ["README.md"], lanes: ["docs-kb"], tags: ["docs-only"] }),
          ],
        },
        relmap: {},
      });
      expect(built.packets.length).toBeGreaterThanOrEqual(1);
      const lanes = new Set(built.passes.map(p => p.lane));
      expect(lanes.has("correctness")).toBe(true);
      expect(lanes.has("security")).toBe(true);
      expect(lanes.has("docs-kb")).toBe(true);
      expect(lanes.has("runtime")).toBe(false);
      const correctness = built.passes.find(p => p.lane === "correctness")!;
      expect(correctness.cluster_ids).toEqual(["pkg"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("no packet exceeds the packet budget when the related-code map is large", async () => {
    const files = Array.from({ length: 6 }, (_, i) => `p${i}/f.go`);
    const diff = files.map(f => fileDiff(f, "change")).join("");
    const relmap: RelatedMap = Object.fromEntries(
      files.map(f => [f, [sym("S", Array.from({ length: 30 }, (_, i) => snip(f, i + 10, 3_000)))]]),
    );
    const built = await buildPackets({
      diff,
      clusterBudget: 10_000,
      packetBudget: 15_000,
      plan: { clusters: files.map(f => cluster({ id: f.split("/")[0]!, files: [f], lanes: ["correctness"] })) },
      relmap,
    });
    expect(built.packets.length).toBeGreaterThan(1);
    for (const p of built.packets) {
      expect(p.tokens).toBeLessThanOrEqual(15_000);
      for (const c of p.clusters) {
        expect(c.tokens).toBeLessThanOrEqual(10_000);
        expect(c.compressed.files.map(f => f.path)).toEqual(c.files);
      }
    }
  });

  test("localLaneDiff packs uncovered hunks for local lanes and the full cluster for cross-cutting", async () => {
    const path = "pkg/a.go";
    const full = `diff --git a/${path} b/${path}\nindex 111..222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,2 @@\n keep\n+covered\n@@ -10,1 +11,2 @@\n keep2\n+uncovered\n`;
    const uncovered = `diff --git a/${path} b/${path}\nindex 111..222 100644\n--- a/${path}\n+++ b/${path}\n@@ -10,1 +11,2 @@\n keep2\n+uncovered\n`;
    const built = await buildPackets({
      diff: full,
      localLaneDiff: uncovered,
      plan: { clusters: [cluster({ id: "pkg", files: [path], lanes: ["correctness", "hygiene"] })] },
      relmap: {},
    });
    const cross = built.packets.find(p => !p.id.endsWith("-local"));
    const local = built.packets.find(p => p.id.endsWith("-local"));
    expect(cross?.lanes).toEqual(["correctness"]);
    expect(local?.lanes).toEqual(["hygiene"]);
    const crossPatch = cross?.clusters[0]?.compressed.files.map(f => f.patch).join("\n") ?? "";
    const localPatch = local?.clusters[0]?.compressed.files.map(f => f.patch).join("\n") ?? "";
    expect(crossPatch).toContain("+covered");
    expect(crossPatch).toContain("+uncovered");
    expect(localPatch).not.toContain("+covered");
    expect(localPatch).toContain("+uncovered");
    expect(built.passes.find(p => p.lane === "correctness")?.packet_id).toBe(cross?.id);
    expect(built.passes.find(p => p.lane === "hygiene")?.packet_id).toBe(local?.id);
  });

  test("without localLaneDiff the packet set is unchanged", async () => {
    const diff = fileDiff("pkg/a.go", "x") + fileDiff("README.md", "docs");
    const plan = {
      clusters: [
        cluster({ id: "pkg", files: ["pkg/a.go"], lanes: ["correctness", "hygiene"] }),
        cluster({ id: "docs", files: ["README.md"], lanes: ["docs-kb"] }),
      ],
    };
    const plain = await buildPackets({ diff, plan, relmap: {} });
    const again = await buildPackets({ diff, plan, relmap: {} });
    expect(plain.packets.map(p => p.id)).toEqual(again.packets.map(p => p.id));
    expect(plain.passes).toEqual(again.passes);
    expect(plain.packets.some(p => p.id.endsWith("-local"))).toBe(false);
    expect(new Set(plain.passes.map(p => p.lane))).toEqual(new Set(["correctness", "hygiene", "docs-kb"]));
  });

  test("every packet, full or local, names the skipped static checks with secrets redacted", async () => {
    const diff = fileDiff("pkg/a.go", "x");
    const base = {
      diff,
      relmap: {},
      plan: { clusters: [cluster({ id: "pkg", files: ["pkg/a.go"], lanes: ["correctness", "hygiene"] })] },
      staticErrors: ["tsc failed: token hunter2", "  "],
      redact: async (text: string) => text.replaceAll("hunter2", "[REDACTED]"),
    };
    for (const built of [await buildPackets(base), await buildPackets({ ...base, localLaneDiff: diff })]) {
      expect(built.packets.length).toBeGreaterThan(0);
      for (const packet of built.packets) {
        expect(packet.staticErrors).toEqual(["tsc failed: token [REDACTED]"]);
        expect(renderPacket(packet)).toContain("- tsc failed: token [REDACTED]");
      }
    }
  });

  test("strips denied relmap files using repo.deny_paths and built-in denylist", async () => {
    const diff = fileDiff("pkg/a.go", "return 1");
    const relmap: RelatedMap = {
      "pkg/a.go": [
        {
          symbol: "Run",
          kind: "func",
          callers: [{ file: "secrets/caller.go", line: 10 }, { file: "pkg/ok.go", line: 3 }],
          callees: [{ file: "internal/vault/token.go", line: 5 }],
          snippets: [
            { loc: { file: "secrets/caller.go", line: 10 }, text: "secretCaller()" },
            { loc: { file: "internal/vault/token.go", line: 5 }, text: "vaultToken()" },
            { loc: { file: "pkg/ok.go", line: 3 }, text: "func ok() {}" },
          ],
        },
      ],
    };
    const built = await buildPackets({
      diff,
      relmap,
      repo: { name: "acme/demo", pack: "go", deny_paths: ["internal/vault/**"] } as never,
      plan: { clusters: [cluster({ id: "pkg", files: ["pkg/a.go"], lanes: ["correctness"] })] },
    });
    const rendered = renderPacket(built.packets[0]!);
    expect(rendered).not.toContain("secrets/caller.go");
    expect(rendered).not.toContain("secretCaller()");
    expect(rendered).not.toContain("internal/vault/token.go");
    expect(rendered).not.toContain("vaultToken()");
    expect(rendered).toContain("pkg/ok.go");
    expect(rendered).toContain("func ok() {}");
  });

  test.skipIf(!Bun.which("gitleaks"))("redacts secrets in Go-expanded functions and relmap snippets", async () => {
    const awsKey = "AKIA" + "THM5K2PQRSTUVWXY";
    const slackToken = ["xoxb", "1234567890", "1234567890", "abcdefghijklmnopqrstuvwx"].join("-");
    const dir = mkdtempSync(join(tmpdir(), "finders-redaction-"));
    try {
      mkdirSync(join(dir, "pkg"));
      // Lines 1-4 hold a secret outside the changed hunk (line 7), pulled in by goexpand.
      writeFileSync(
        join(dir, "pkg", "a.go"),
        [
          "package pkg",
          "",
          "func Compute() string {",
          `\tconst key = "${awsKey}"`,
          "\tvar x = 1",
          "\t_ = x",
          "\treturn key",
          "}",
          "",
        ].join("\n"),
      );
      const diff = [
        "diff --git a/pkg/a.go b/pkg/a.go",
        "index 111..222 100644",
        "--- a/pkg/a.go",
        "+++ b/pkg/a.go",
        "@@ -6,2 +6,2 @@ func Compute() string {",
        " \t_ = x",
        "-\treturn \"\"",
        "+\treturn key",
        "",
      ].join("\n");
      const relmap: RelatedMap = {
        "pkg/a.go": [
          sym("Compute", [{ loc: { file: "pkg/other.go", line: 1 }, text: `const s = "${slackToken}"` }]),
        ],
      };
      const built = await buildPackets({
        diff,
        headTree: dir,
        relmap,
        plan: { clusters: [cluster({ id: "pkg", files: ["pkg/a.go"], lanes: ["correctness"] })] },
      });
      const rendered = renderPacket(built.packets[0]!);
      expect(rendered).not.toContain(awsKey);
      expect(rendered).not.toContain(slackToken);
      expect(rendered).toContain("[REDACTED:aws-access-token]");
      expect(rendered).toContain("[REDACTED:slack-bot-token]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("splits an oversized multi-file cluster into sub-clusters within clusterBudget", async () => {
    const bigLine = "x".repeat(600);
    const files = ["pkg/a.go", "pkg/b.go", "pkg/c.go", "pkg/d.go"];
    const body = Array.from({ length: 12 }, (_, i) => `+v${i} := "${bigLine}"`).join("\n");
    const diff = files
      .map(f => `diff --git a/${f} b/${f}\nindex 111..222 100644\n--- a/${f}\n+++ b/${f}\n@@ -1,1 +1,13 @@\n keep\n${body}\n`)
      .join("");
    const built = await buildPackets({
      diff,
      clusterBudget: 3_000,
      packetBudget: 3_000,
      plan: { clusters: [cluster({ id: "pkg", files, lanes: ["correctness"] })] },
      relmap: {},
    });
    expect(built.packets.length).toBeGreaterThan(1);
    const packedFiles = built.packets.flatMap(p => p.clusters.flatMap(c => c.files)).sort();
    expect(packedFiles).toEqual(files);
    for (const p of built.packets) {
      expect(p.tokens).toBeLessThanOrEqual(3_000);
    }
  });
});
