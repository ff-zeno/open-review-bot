import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";
import type { GlobalConfig } from "../lib/types.ts";
import { GitHubAuth, type FetchFn } from "./auth.ts";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const ID_ENV = "FLUX_REVIEW_GH_APP_ID";
const KEY_ENV = "FLUX_REVIEW_GH_APP_PRIVATE_KEY";

const infisical: GlobalConfig["infisical"] = {
  project_id: "x",
  env: "prod",
  path: "/flux-review",
  anthropic_key_env: "A",
  github_app_id_env: ID_ENV,
  github_app_private_key_env: KEY_ENV,
};

function mockFetch(routes: Record<string, { status?: number; body: unknown }>): { fetch: FetchFn; calls: string[] } {
  const calls: string[] = [];
  const fetchFn: FetchFn = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const key = `${method} ${url}`;
    calls.push(key);
    const hit = routes[key];
    if (!hit) return new Response(`unmocked ${key}`, { status: 599 });
    return new Response(JSON.stringify(hit.body), {
      status: hit.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch: fetchFn, calls };
}

afterEach(() => {
  delete process.env[ID_ENV];
  delete process.env[KEY_ENV];
});

describe("GitHubAuth.installationToken", () => {
  test("reads env at call time and caches until 5 min before expiry", async () => {
    process.env[ID_ENV] = "99";
    process.env[KEY_ENV] = privateKey;
    let now = Date.parse("2026-04-01T12:00:00.000Z");
    const { fetch, calls } = mockFetch({
      "GET https://gh.test/repos/acme/app/installation": { body: { id: 7 } },
      "POST https://gh.test/app/installations/7/access_tokens": {
        body: { token: "ghs_cached", expires_at: "2026-04-01T13:00:00.000Z" },
      },
    });
    const auth = new GitHubAuth({ cfg: { infisical }, fetch, now: () => now, apiBase: "https://gh.test" });
    expect(await auth.installationToken("acme/app")).toBe("ghs_cached");
    expect(await auth.installationToken("acme/app")).toBe("ghs_cached");
    expect(calls.filter(c => c.startsWith("POST")).length).toBe(1);

    now = Date.parse("2026-04-01T12:56:00.000Z");
    await auth.installationToken("acme/app");
    expect(calls.filter(c => c.startsWith("POST")).length).toBe(2);
  });

  test("throws on missing env without fetching", async () => {
    const { fetch, calls } = mockFetch({});
    const auth = new GitHubAuth({ cfg: { infisical }, fetch, apiBase: "https://gh.test" });
    expect(() => auth.appJwt()).toThrow(/missing env FLUX_REVIEW_GH_APP_ID/);
    expect(calls.length).toBe(0);
  });
});
