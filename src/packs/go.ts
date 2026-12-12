import { relatedCode } from "../context/relmap.ts";
import { DEFAULT_LANES } from "../route/types.ts";
import { normalizeRepoPath } from "../prepare/match.ts";
import { runStatic } from "../static/index.ts";
import type { StackPack, StaticCheckOpts, StaticCheckResult } from "./types.ts";

export const GO_GENERATED_GLOBS: readonly string[] = [
  "**/*.pb.go",
  "**/*.pb.cc",
  "**/*_pb2.py",
  "**/*.pb.swift",
  "**/*.pb.rb",
  "**/*.pb.php",
  "**/*.pb.h",
  "**/*.pb.ts",
  "**/__generated__/**",
  "**/openapi_client/**",
  "**/openapi_server/**",
  "**/*.graphql.ts",
  "**/*.generated.ts",
  "**/*.generated.js",
  "**/*.graphql.js",
  "**/*_grpc.py",
  "**/*Grpc.java",
  "**/*Grpc.cs",
  "**/*_grpc.ts",
  "**/*_grpc.js",
  "**/*_gen.go",
  "**/*generated.go",
  "**/zz_generated*.go",
  "**/*.min.js",
  "**/*.min.css",
  "**/*.js.map",
  "**/*.ts.map",
  "**/*.css.map",
];

/** Go files cluster by package directory; everything else by top-level feature dir. */
export function goClusterKey(path: string): string {
  const p = normalizeRepoPath(path);
  const parts = p.split("/").filter(Boolean);
  if (parts.length === 0) return ".";
  if (p.endsWith(".go")) return parts.length === 1 ? "." : parts.slice(0, -1).join("/");
  return parts.length === 1 ? "." : parts[0]!;
}

export const goPack: StackPack = {
  name: "go",
  generatedGlobs: GO_GENERATED_GLOBS,
  defaultLanes: DEFAULT_LANES,
  clusterKey: goClusterKey,
  relatedContext: relatedCode,
  verifyFilter(path: string): boolean {
    return normalizeRepoPath(path).endsWith(".go");
  },
  expandPath(path: string): boolean {
    return normalizeRepoPath(path).endsWith(".go");
  },
  staticChecks(opts: StaticCheckOpts): Promise<StaticCheckResult> {
    return runStatic({
      root: opts.root,
      ruleDir: opts.repo?.static?.rule_pack ?? "rules/example",
      headDir: opts.headDir,
      baseDir: opts.baseDir,
      deadcodeModules: opts.repo?.static?.deadcode_modules ?? [],
      diffPatch: opts.diffPatch,
      toolsBin: opts.toolsBin,
      baseSha: opts.baseSha,
      cacheDir: opts.cacheDir,
      timeoutSec: opts.timeoutSec,
      signal: opts.signal,
    });
  },
};
