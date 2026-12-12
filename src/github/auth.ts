import type { GlobalConfig } from "../lib/types.ts";
import { createAppJwt } from "./jwt.ts";

const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export class GitHubError extends Error {
  override name = "GitHubError";
  constructor(
    readonly status: number,
    readonly method: string,
    readonly url: string,
    readonly body: string,
  ) {
    super(`GitHub ${method} ${url} -> ${status}: ${body.slice(0, 200)}`);
  }
}

export function splitRepo(repo: string): { owner: string; name: string } {
  const i = repo.indexOf("/");
  if (i <= 0 || i === repo.length - 1 || repo.includes("/", i + 1)) {
    throw new Error(`repo must be owner/name: ${repo}`);
  }
  return { owner: repo.slice(0, i), name: repo.slice(i + 1) };
}

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type GitHubAuthOpts = {
  cfg: Pick<GlobalConfig, "github" | "infisical">;
  fetch?: FetchFn;
  now?: () => number;
  apiBase?: string;
  sleep?: (ms: number) => Promise<void>;
};

export class GitHubAuth {
  private readonly cfg: Pick<GlobalConfig, "github" | "infisical">;
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;
  readonly apiBase: string;
  private readonly installIds = new Map<string, number>();
  private readonly tokens = new Map<number, { token: string; expiresAt: number }>();
  private botLoginCache: string | null = null;

  constructor(opts: GitHubAuthOpts) {
    this.cfg = opts.cfg;
    this.fetchFn = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
    this.apiBase = (opts.apiBase ?? "https://api.github.com").replace(/\/$/, "");
  }

  appJwt(): string {
    const idName = this.cfg.github?.app_id_env ?? this.cfg.infisical?.github_app_id_env ?? "GITHUB_APP_ID";
    const keyName = this.cfg.github?.private_key_env ?? this.cfg.infisical?.github_app_private_key_env ?? "GITHUB_APP_PRIVATE_KEY";
    const appId = process.env[idName]?.trim();
    const pem = process.env[keyName];
    if (!appId) throw new Error(`missing env ${idName}`);
    if (!pem?.trim()) throw new Error(`missing env ${keyName}`);
    return createAppJwt(appId, pem, this.now());
  }

  async installationId(repo: string): Promise<number> {
    const cached = this.installIds.get(repo);
    if (cached != null) return cached;
    const { owner, name } = splitRepo(repo);
    const body = await this.appRequest("GET", `${this.apiBase}/repos/${owner}/${name}/installation`);
    const id = isRecord(body) && typeof body.id === "number" ? body.id : null;
    if (id == null) throw new Error(`installation id missing for ${repo}`);
    this.installIds.set(repo, id);
    return id;
  }

  async installationToken(repo: string): Promise<string> {
    const id = await this.installationId(repo);
    const hit = this.tokens.get(id);
    if (hit && hit.expiresAt - REFRESH_MARGIN_MS > this.now()) return hit.token;
    const body = await this.appRequest("POST", `${this.apiBase}/app/installations/${id}/access_tokens`, "{}");
    if (!isRecord(body) || typeof body.token !== "string" || typeof body.expires_at !== "string") {
      throw new Error(`installation token response invalid for ${repo}`);
    }
    const expiresAt = Date.parse(body.expires_at);
    if (!Number.isFinite(expiresAt)) throw new Error(`installation token expires_at invalid for ${repo}`);
    this.tokens.set(id, { token: body.token, expiresAt });
    return body.token;
  }

  /** `{slug}[bot]` for the GitHub App, cached. */
  async botLogin(): Promise<string> {
    if (this.botLoginCache) return this.botLoginCache;
    const body = await this.appRequest("GET", `${this.apiBase}/app`);
    const slug = isRecord(body) && typeof body.slug === "string" ? body.slug : null;
    if (!slug) throw new Error("GitHub app slug missing");
    this.botLoginCache = `${slug}[bot]`;
    return this.botLoginCache;
  }
  private async appRequest(method: string, url: string, body?: string): Promise<unknown> {
    const res = await this.fetchFn(url, {
      method,
      headers: {
        Authorization: `Bearer ${this.appJwt()}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "open-review-bot",
        ...(body != null ? { "Content-Type": "application/json" } : {}),
      },
      body,
    });
    const text = await res.text();
    if (!res.ok) throw new GitHubError(res.status, method, url, text);
    if (!text) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error(`GitHub ${method} ${url}: response is not JSON`);
    }
  }
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
