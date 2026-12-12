import { describe, expect, test } from "bun:test";
import { bestPriorMatch, jaccard, matchesPrior, similarTitle, titleTokens } from "./match.ts";
import { MEMORY_TITLE_JACCARD, type PriorFinding } from "./types.ts";

function prior(over: Partial<PriorFinding> = {}): PriorFinding {
  return {
    repo: "org/repo",
    fingerprint: "aaaaaaaaaaaa",
    file: "src/a.ts",
    line: 10,
    title: "off by one in slice",
    outcome: "posted",
    first_raised_pr: 1,
    source_pr: 1,
    source_job_id: "job-1",
    ...over,
  };
}

describe("finding memory matching", () => {
  test("documents the title Jaccard threshold", () => {
    expect(MEMORY_TITLE_JACCARD).toBe(0.4);
    expect(similarTitle("off by one in slice", "off-by-one in the slice")).toBe(true);
    expect(similarTitle("off by one in slice", "missing auth check")).toBe(false);
  });

  test("same file within 5 lines and similar title matches", () => {
    const p = prior();
    expect(matchesPrior({ file: "src/a.ts", line: 14, title: "off by one in slice" }, p)).toBe(true);
    expect(matchesPrior({ file: "src/a.ts", line: 16, title: "off by one in slice" }, p)).toBe(false);
    expect(matchesPrior({ file: "src/b.ts", line: 10, title: "off by one in slice" }, p)).toBe(false);
  });

  test("exact fingerprint matches even if the line moved", () => {
    const p = prior({ fingerprint: "deadbeef0001" });
    expect(matchesPrior({ file: "src/a.ts", line: 99, title: "other", fingerprint: "deadbeef0001" }, p)).toBe(true);
  });

  test("won't-fix outranks posted and refuted on the same location", () => {
    const hit = bestPriorMatch({ file: "src/a.ts", line: 10, title: "off by one in slice" }, [
      prior({ outcome: "posted", fingerprint: "111111111111" }),
      prior({ outcome: "wontfix", fingerprint: "222222222222", reason: "style" }),
      prior({ outcome: "refuted", fingerprint: "333333333333" }),
    ]);
    expect(hit?.outcome).toBe("wontfix");
    expect(hit?.reason).toBe("style");
  });

  test("blank titles do not match each other", () => {
    expect(jaccard(titleTokens(""), titleTokens(""))).toBe(0);
    expect(similarTitle("", "")).toBe(false);
  });
});
