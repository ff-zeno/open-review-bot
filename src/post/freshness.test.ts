import { describe, expect, test } from "bun:test";
import { QueueStore } from "../queue/store.ts";
import { enqueueForPostHead, incrementalReviewLabel, postHeadAction } from "./freshness.ts";

const repo = "acme/example-service";
const oldSha = "56db739aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const newSha = "e0b12debbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function store(): QueueStore {
  return new QueueStore(":memory:", 2, () => new Date("2026-03-15T12:00:00.000Z"));
}

describe("postHeadAction", () => {
  test("same head posts only", () => {
    expect(postHeadAction(oldSha, oldSha, true)).toBe("post");
  });

  test("head moved at post time posts and enqueues incremental", () => {
    expect(postHeadAction(oldSha, newSha, true)).toBe("post_and_enqueue");
    const q = store();
    const a = q.enqueue({ repo, pr: 1643, head_sha: oldSha, base_ref: "develop" });
    q.transition(a.job.id, "preparing");
    q.transition(a.job.id, "reviewing");
    // The finished review keeps its own state; only the follow-up job is new.
    q.setLastReviewed(repo, 1643, oldSha);
    const follow = enqueueForPostHead(input => q.enqueue(input), a.job, { head_sha: newSha, base_sha: "c".repeat(40) }, "post_and_enqueue");
    expect(follow?.inserted).toBe(true);
    expect(follow?.job.head_sha).toBe(newSha);
    expect(follow?.job.since_sha).toBe(oldSha);
    // The follow-up pins the PR's current base at admission.
    expect(follow?.job.base_sha).toBe("c".repeat(40));
    expect(q.get(a.job.id)?.state).toBe("reviewing");
  });

  test("force-push at post time skips posting and enqueues a full review", () => {
    expect(postHeadAction(oldSha, newSha, false)).toBe("skip_and_full");
    const q = store();
    const a = q.enqueue({ repo, pr: 1643, head_sha: oldSha, base_ref: "develop" });
    q.transition(a.job.id, "preparing");
    q.transition(a.job.id, "reviewing");
    const follow = enqueueForPostHead(input => q.enqueue(input), a.job, { head_sha: newSha, base_sha: "c".repeat(40) }, "skip_and_full");
    q.transition(a.job.id, "skipped", "head_rewritten");
    expect(follow?.inserted).toBe(true);
    expect(follow?.job.head_sha).toBe(newSha);
    expect(follow?.job.since_sha).toBeNull();
    expect(q.get(a.job.id)?.state).toBe("skipped");
  });
});

test("incremental summary names the sha range", () => {
  expect(incrementalReviewLabel(oldSha, newSha)).toBe("incremental review of 56db739..e0b12de");
});
