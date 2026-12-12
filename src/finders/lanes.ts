import type { Category } from "../lib/types.ts";
import { DEFAULT_LANES } from "../route/types.ts";

export const FINDER_LANES: readonly string[] = [...DEFAULT_LANES, "performance", "a11y-ux"];

export const LANE_CATEGORY: Record<string, Category> = {
  correctness: "correctness",
  security: "security",
  runtime: "runtime",
  contracts: "contracts",
  "sql-data": "data",
  deploy: "deploy",
  hygiene: "hygiene",
  "other-code": "correctness",
  tests: "tests",
  "docs-kb": "docs",
  performance: "performance",
  "a11y-ux": "a11y",
};

/** Cross-cutting lanes can find defects created when PRs combine; local lanes judge a hunk on its own. */
export const LANE_CLASS: Record<string, "cross-cutting" | "local"> = {
  correctness: "cross-cutting",
  security: "cross-cutting",
  contracts: "cross-cutting",
  "sql-data": "cross-cutting",
  deploy: "cross-cutting",
  runtime: "cross-cutting",
  hygiene: "local",
  tests: "local",
  "docs-kb": "local",
  "other-code": "local",
  performance: "local",
  "a11y-ux": "local",
};
