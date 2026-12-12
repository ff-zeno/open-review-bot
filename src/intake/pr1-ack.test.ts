import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { GitHubClient } from "../github/client.ts";
import { QueueStore } from "../queue/store.ts";
import type { RepoConfig } from "../lib/types.ts";
import { pollOnce } from "./poller.ts";

const repo = "acme/app";
const sha = "a".repeat(40);
const instant = new Date("2026-01-10T00:00:00Z");
const repoConfig: RepoConfig = { name: repo, pack: "go", base_branches: ["develop"], clone_url: "https://github.com/acme/app.git", max_inline: 15, gitleaks_config: null, deny_paths: [], lanes: {} };
process.env.PRK_ACK_APP_ID = "99";
process.env.PRK_ACK_KEY ??= generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;

function fixture(channel: "nested" | "root" | "issue", full = false, failReply = false) {
  const writes: Array<{ path: string; body: Record<string, unknown> }> = [];
  const reads: string[] = [];
  const comment = (id: number, body: string, root?: number) => ({ id, body, user: { login: "ada", type: "User" }, html_url: `https://github.com/${repo}/pull/12#issuecomment-${id}`, pull_request_url: `https://gh.test/repos/${repo}/pulls/12`, ...(root ? { in_reply_to_id: root } : {}) });
  const mention = `@flux-review ${full ? "full review" : "review"}`;
  const reviews = channel === "nested" ? [comment(100, "root"), comment(200, "intermediate", 100), comment(300, mention, 100)] : channel === "root" ? [comment(100, mention)] : [];
  const gh = new GitHubClient({
    cfg: { infisical: { project_id: "x", env: "dev", path: "/x", anthropic_key_env: "A", github_app_id_env: "PRK_ACK_APP_ID", github_app_private_key_env: "PRK_ACK_KEY" } },
    apiBase: "https://gh.test", now: () => instant.getTime(), sleep: async () => {},
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      if (method === "POST" && path.endsWith("/access_tokens")) return Response.json({ token: "local_fake", expires_at: "2099-01-01T00:00:00Z" });
      if (method === "POST") {
        writes.push({ path, body: JSON.parse(String(init?.body)) });
        if (path.endsWith("/reactions")) return Response.json({ id: 900 });
        if (path === `/repos/${repo}/pulls/12/comments/100/replies` || path === `/repos/${repo}/issues/12/comments`) return failReply ? Response.json({ message: "ack unavailable" }, { status: 422 }) : Response.json({ id: 901 });
        // GitHub only accepts the top-level comment identity for review-thread replies.
        return Response.json({ message: "not a root review comment" }, { status: 422 });
      }
      reads.push(path);
      if (path === "/app") return Response.json({ slug: "flux-review" });
      if (path.endsWith("/installation")) return Response.json({ id: 7 });
      if (path.endsWith("/issues/comments")) return Response.json(channel === "issue" ? [comment(400, mention)] : []);
      if (path.endsWith("/pulls/comments")) return Response.json(reviews);
      if (path === `/repos/${repo}/pulls`) return Response.json([{ number: 12, title: "change", html_url: `https://github.com/${repo}/pull/12`, created_at: "2025-01-01T00:00:00Z", updated_at: instant.toISOString(), base: { ref: "develop", sha: "b".repeat(40) }, head: { sha }, user: { login: "ada" } }]);
      throw new Error(`Unexpected GitHub request: ${method} ${path}`);
    },
  });
  const queue = new QueueStore(":memory:", 2, () => instant);
  const poll = () => pollOnce({ cfg: { poll_interval_s: 60, mention_handle: "flux-review", mode: "live" }, repos: new Map([[repo, repoConfig]]), gh, queue, now: () => instant, startedAt: instant });
  return { queue, poll, writes, reads };
}

// case: CRK-001
// case: CRK-002
for (const failReply of [false, true]) test(`nested mention keeps original identity and acknowledges root (failure=${failReply})`, async () => {
  const f = fixture("nested", false, failReply);
  try {
    expect((await f.poll()).mentions_enqueued).toBe(1);
    expect((await f.poll()).mentions_enqueued).toBe(0);
    expect(f.queue.listByState("queued")).toHaveLength(1);
    expect(f.writes.map(w => w.path)).toEqual([`/repos/${repo}/pulls/comments/300/reactions`, `/repos/${repo}/pulls/12/comments/100/replies`]);
    expect(f.writes[0]?.body).toEqual({ content: "eyes" });
    expect(f.writes[1]?.body.body).toContain("queued");
    expect(f.writes[1]?.body.body).toContain("not started yet");
    expect(f.reads.filter(p => /\/pulls\/comments\/\d+$/.test(p))).toEqual([]);
    expect(f.queue.claimNext()?.state).toBe("preparing");
  } finally { f.queue.close(); }
});

// case: CRK-003
for (const channel of ["root", "issue"] as const) test(`${channel} ordinary fresh request queues and acknowledges once`, async () => {
  const f = fixture(channel);
  try {
    expect((await f.poll()).mentions_enqueued).toBe(1);
    expect((await f.poll()).mentions_enqueued).toBe(0);
    expect(f.queue.listByState("queued")).toHaveLength(1);
    expect(f.writes.map(w => w.path)).toEqual(channel === "root" ? [`/repos/${repo}/pulls/comments/100/reactions`, `/repos/${repo}/pulls/12/comments/100/replies`] : [`/repos/${repo}/issues/comments/400/reactions`, `/repos/${repo}/issues/12/comments`]);
  } finally { f.queue.close(); }
});

// case: CRK-003
for (const channel of ["root", "issue"] as const) for (const full of [false, true]) test(`${channel} trigger retains acknowledgement channel and explicit full policy (full=${full})`, async () => {
  const f = fixture(channel, full);
  try {
    const prior = f.queue.enqueue({ repo, pr: 12, head_sha: sha, base_ref: "develop" }).job;
    f.queue.transition(prior.id, "preparing");
    f.queue.transition(prior.id, "reviewing");
    f.queue.complete(prior.id, { schema_version: 1, review: { schema_version: 1, job_id: prior.id, head_sha: sha, walkthrough: ["w"], lanes: [], findings: [], dropped: [] }, summary_markdown: "original", completed_at: instant.toISOString() });
    expect((await f.poll()).mentions_enqueued).toBe(1);
    expect((await f.poll()).mentions_enqueued).toBe(0);
    expect(f.queue.get(prior.id)?.state).toBe("completed");
    const jobs = f.queue.listByState("queued");
    expect(jobs).toHaveLength(0);
    const statusWrites = f.writes.filter(w => w.path === `/repos/${repo}/statuses/${sha}`);
    expect(statusWrites).toHaveLength(1);
    expect(statusWrites[0]?.body).toMatchObject({ state: "success" });
    const ackWrites = f.writes.filter(w => w.path !== `/repos/${repo}/statuses/${sha}`);
    expect(ackWrites.map(w => w.path)).toEqual(channel === "root" ? [`/repos/${repo}/pulls/comments/100/reactions`, `/repos/${repo}/pulls/12/comments/100/replies`] : [`/repos/${repo}/issues/comments/400/reactions`, `/repos/${repo}/issues/12/comments`]);
  } finally { f.queue.close(); }
});
