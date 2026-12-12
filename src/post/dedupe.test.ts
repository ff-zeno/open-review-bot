import { describe, expect, test } from "bun:test";
import type { ReviewFinding } from "../lib/types.ts";
import { dropPostedDuplicates, type PostedComment } from "./dedupe.ts";

function finding(over: Partial<ReviewFinding> & Pick<ReviewFinding, "file" | "title">): ReviewFinding {
  return {
    priority: "P1",
    category: "correctness",
    line: 14,
    body: "problem",
    fix: "fix",
    evidence: "evidence",
    agent_prompt: "do it",
    lanes: ["correctness"],
    ...over,
  };
}

function ours(over: Partial<PostedComment>): PostedComment {
  return {
    user: "open-review-bot[bot]",
    path: "a.go",
    line: 12,
    start_line: 12,
    body: "🐞 Correctness | 🔴 PRIORITY-1\n\n**nil deref on empty batch**\n",
    ...over,
  };
}

describe("dropPostedDuplicates", () => {
  test("keeps findings when there are no comments from our app", () => {
    const f = finding({ file: "a.go", title: "nil deref on empty batch" });
    expect(dropPostedDuplicates([f], [{ ...ours({ user: "coderabbitai[bot]" }) }])).toEqual([f]);
  });

  test("drops same file overlapping line window and category", () => {
    const f = finding({ file: "a.go", title: "a different title", line: 14, category: "correctness" });
    const kept = dropPostedDuplicates([f], [ours({ line: 12, start_line: 10 })]);
    expect(kept).toEqual([]);
  });

  test("drops normalized title similarity on the same file", () => {
    const f = finding({ file: "a.go", title: "Nil deref on empty batch!", line: 80 });
    const kept = dropPostedDuplicates([f], [ours({ line: 12 })]);
    expect(kept).toEqual([]);
  });

  test("keeps a different file even with a similar title", () => {
    const f = finding({ file: "b.go", title: "nil deref on empty batch", line: 14 });
    const kept = dropPostedDuplicates([f], [ours({ path: "a.go" })]);
    expect(kept).toHaveLength(1);
  });

  test("ignores humans and keeps unmatched findings", () => {
    const keep = finding({ file: "c.go", title: "missing owner filter", line: 3, category: "security" });
    const drop = finding({ file: "a.go", title: "nil deref on empty batch", line: 14 });
    const kept = dropPostedDuplicates(
      [keep, drop],
      [ours({}), { user: "ada", path: "c.go", line: 3, start_line: 3, body: "**missing owner filter**" }],
    );
    expect(kept).toEqual([keep]);
  });

  test("matches a custom GitHub App slug passed as the bot login", () => {
    const f = finding({ file: "a.go", title: "nil deref on empty batch" });
    const posted = ours({ user: "acme-reviewer[bot]" });
    expect(dropPostedDuplicates([f], [posted], "acme-reviewer[bot]")).toEqual([]);
    expect(dropPostedDuplicates([f], [posted])).toEqual([f]);
  });

  test("recognizes our comments by marker, including the legacy flux-review marker, when the author login is unknown", () => {
    const f = finding({ file: "a.go", title: "nil deref on empty batch" });
    expect(dropPostedDuplicates([f], [ours({ user: "someone[bot]", body: "**open-review-bot**\n\n**nil deref on empty batch**\n" })])).toEqual([]);
    expect(dropPostedDuplicates([f], [ours({ user: "someone[bot]", body: "**flux-review**\n\n**nil deref on empty batch**\n" })])).toEqual([]);
  });
});
