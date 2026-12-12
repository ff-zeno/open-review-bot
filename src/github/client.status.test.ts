import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";
import type { GlobalConfig } from "../lib/types.ts";
import type { FetchFn } from "./auth.ts";
import { GitHubClient } from "./client.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const ID_ENV = "FLUX_REVIEW_GH_APP_ID_STATUS_TEST";
const KEY_ENV = "FLUX_REVIEW_GH_APP_PRIVATE_KEY_STATUS_TEST";
const infisical: GlobalConfig["infisical"] = { project_id: "x", env: "prod", path: "/flux-review", anthropic_key_env: "A", github_app_id_env: ID_ENV, github_app_private_key_env: KEY_ENV };

function makeClient(routes: Record<string, { status?: number; body: unknown }>, bodies: string[]): GitHubClient {
  process.env[ID_ENV] = "99";
  process.env[KEY_ENV] = privateKey;
  const fetchFn: FetchFn = async (input, init) => {
    const key = `${(init?.method ?? "GET").toUpperCase()} ${String(input)}`;
    if (init?.body) bodies.push(String(init.body));
    const hit = routes[key];
    if (!hit) return new Response(`unmocked ${key}`, { status: 599 });
    return new Response(JSON.stringify(hit.body), { status: hit.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return new GitHubClient({ cfg: { infisical }, fetch: fetchFn, now: () => Date.parse("2026-04-01T12:00:00.000Z"), apiBase: "https://gh.test" });
}

const auth = {
  "GET https://gh.test/repos/acme/app/installation": { body: { id: 7 } },
  "POST https://gh.test/app/installations/7/access_tokens": { body: { token: "ghs_t", expires_at: "2026-04-01T13:00:00.000Z" } },
};

afterEach(() => {
  delete process.env[ID_ENV];
  delete process.env[KEY_ENV];
});

describe("GitHub status and stale comparison APIs", () => {
  test("posts the commit status through the installation client", async () => {
    const bodies: string[] = [];
    const gh = makeClient({ ...auth, "POST https://gh.test/repos/acme/app/statuses/abc": { body: {} } }, bodies);
    await gh.createCommitStatus("acme/app", "abc", "pending", "open-review-bot review in progress");
    expect(JSON.parse(bodies.at(-1)!)).toMatchObject({ state: "pending", context: "open-review-bot", description: "open-review-bot review in progress" });
  });

  test("normalizes compare commits and changed files", async () => {
    const bodies: string[] = [];
    const gh = makeClient({ ...auth, "GET https://gh.test/repos/acme/app/compare/old...new": { body: { status: "ahead", ahead_by: 4, total_commits: 4, files: [{ filename: "src/a.go", additions: 3, deletions: 1 }] } } }, bodies);
    await expect(gh.compareCommits("acme/app", "old", "new")).resolves.toEqual({ status: "ahead", ahead_by: 4, total_commits: 4, files: [{ filename: "src/a.go", additions: 3, deletions: 1 }] });
  });
});
