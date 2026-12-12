import type { ReviewService } from "../api/service.ts";
import { REVIEW_STATES, type ReviewState } from "../api/types.ts";
import { dashboardJobs, renderHtml, renderLogin, renderSummaryText, STALE_SCRIPT_CSP, type LoginNotice } from "../dashboard/index.ts";
import { renderReportPage, THEME_SCRIPT_CSP } from "../report/html.ts";
import { reportMetaFromStatus } from "../report/model.ts";
import type { HttpConfig, Identity, RepoConfig } from "../lib/types.ts";
import { isPlainBranchName } from "../prepare/mirror.ts";
import type { QueueStore } from "../queue/store.ts";
import { authenticate, bearerToken, canRead, canSubmit, identityRepositories, LoginThrottle, readableRepos, SessionStore } from "./auth.ts";

export interface HttpServerDeps {
  http: HttpConfig;
  identities: readonly Identity[];
  repos: ReadonlyMap<string, RepoConfig>;
  service: ReviewService;
  queue: QueueStore;
  workDir: string;
  now?: () => Date;
  log?: (msg: string) => void;
}

export type HttpHandler = (req: Request) => Promise<Response>;

const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const JOB_ID = /^[A-Za-z0-9._-]{1,200}$/;
const SUBMIT_KEYS = new Set(["repository", "head_sha", "base_sha", "base_ref", "title", "force"]);
const API_HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
// `same-origin`, not `no-referrer`: under `no-referrer` browsers send `Origin: null` on form posts, which the
// same-origin check would refuse. Cross-origin navigations still carry no referrer.
const HTML_BASE = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "same-origin", "X-Content-Type-Options": "nosniff" };
const CSP_DASHBOARD = `default-src 'none'; style-src 'unsafe-inline'; script-src ${STALE_SCRIPT_CSP}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
const CSP_LOGIN = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const CSP_REPORT = `default-src 'none'; style-src 'unsafe-inline'; script-src ${THEME_SCRIPT_CSP}; frame-ancestors 'none'; base-uri 'none'`;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...API_HEADERS, "Content-Type": "application/json", ...headers } });
/** One body for unknown, unconfigured and unauthorized: callers cannot tell them apart. */
const notFound = () => json(404, { error: "not_found" });
const badRequest = (detail: string) => json(400, { error: "bad_request", detail });
const html = (status: number, body: string, csp: string, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { ...HTML_BASE, "Content-Security-Policy": csp, ...headers } });
const redirect = (location: string, headers: Record<string, string> = {}) =>
  new Response(null, { status: 303, headers: { "Cache-Control": "no-store", Location: location, ...headers } });
const plainNotFound = () =>
  new Response("Not found.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });

/** Read at most `max` bytes; null when the body is larger. */
async function readLimited(req: Request, max: number): Promise<string | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > max) return null;
  if (!req.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req.body) {
    size += chunk.byteLength;
    if (size > max) return null;
    chunks.push(chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Exactly the named query parameters, each at most once; null on anything else. */
function query(url: URL, allowed: readonly string[]): Map<string, string> | null {
  const out = new Map<string, string>();
  for (const [k, v] of url.searchParams) {
    if (!allowed.includes(k) || out.has(k)) return null;
    out.set(k, v);
  }
  return out;
}

function cookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim() || null;
  }
  return null;
}

export function createHttpHandler(deps: HttpServerDeps): HttpHandler {
  const { http, identities, service } = deps;
  const now = deps.now ?? (() => new Date());
  const origin = new URL(http.public_origin);
  const sessions = new SessionStore(http.session_ttl_s * 1000, () => now().getTime());
  const loginThrottle = new LoginThrottle(() => now().getTime());
  // `__Host-` binds the cookie to this exact origin over HTTPS; plain HTTP is allowed only in explicit dev mode.
  const cookieName = http.dev_insecure_http ? "orb_session" : "__Host-orb_session";
  const cookieAttrs = "; Path=/; HttpOnly; SameSite=Strict" + (http.dev_insecure_http ? "" : "; Secure");
  const setCookie = (id: string) => `${cookieName}=${id}${cookieAttrs}; Max-Age=${http.session_ttl_s}`;
  const clearCookie = `${cookieName}=${cookieAttrs}; Max-Age=0`;
  const byName = new Map(identities.map(i => [i.name, i]));

  const sessionIdentity = (req: Request): Identity | null => {
    const name = sessions.lookup(cookie(req, cookieName));
    return name ? byName.get(name) ?? null : null;
  };
  const sameOrigin = (req: Request) => req.headers.get("origin") === origin.origin;

  async function api(req: Request, url: URL): Promise<Response> {
    const identity = authenticate(identities, bearerToken(req.headers.get("authorization")));
    if (!identity) return json(401, { error: "unauthenticated" }, { "WWW-Authenticate": "Bearer" });
    const path = url.pathname;

    if (path === "/v1/reviews" && req.method === "POST") {
      if (url.search) return badRequest("no query parameters allowed");
      const body = await readLimited(req, http.max_body_bytes);
      if (body === null) return json(413, { error: "payload_too_large" });
      let input: unknown;
      try { input = JSON.parse(body); } catch { return badRequest("body must be JSON"); }
      if (!input || typeof input !== "object" || Array.isArray(input)) return badRequest("body must be a JSON object");
      const o = input as Record<string, unknown>;
      for (const k of Object.keys(o)) if (!SUBMIT_KEYS.has(k)) return badRequest(`unknown field ${k.slice(0, 64)}`);
      if (typeof o.repository !== "string" || !REPO.test(o.repository)) return badRequest("repository must be owner/name");
      if (typeof o.head_sha !== "string" || !SHA.test(o.head_sha)) return badRequest("head_sha must be 40 lowercase hex characters");
      if (typeof o.base_sha !== "string" || !SHA.test(o.base_sha)) return badRequest("base_sha must be 40 lowercase hex characters");
      if (typeof o.base_ref !== "string" || !isPlainBranchName(o.base_ref)) return badRequest("base_ref must be a plain branch name");
      if (o.title != null && (typeof o.title !== "string" || [...o.title].length > 256)) return badRequest("title must be a string of at most 256 characters");
      if (o.force !== undefined && typeof o.force !== "boolean") return badRequest("force must be a boolean");
      if (!canSubmit(identity, o.repository)) return notFound();
      const outcome = await service.submit({ repository: o.repository, head_sha: o.head_sha, base_sha: o.base_sha, base_ref: o.base_ref, title: (o.title as string | null | undefined) ?? null, requested_by: identity.name, force: o.force as boolean | undefined });
      switch (outcome.kind) {
        case "accepted": return json(202, { job_id: outcome.status.job_id, state: outcome.status.state, created: outcome.created });
        case "unavailable": return notFound();
        case "unprocessable": return json(422, { error: "unprocessable", reason: outcome.reason });
        case "busy": return json(outcome.status, { error: "busy" }, { "Retry-After": "60" });
      }
    }

    if (req.method !== "GET") return json(405, { error: "method_not_allowed" }, { Allow: path === "/v1/reviews" ? "GET, POST" : "GET" });

    if (path === "/v1/me") {
      if (url.search) return badRequest("no query parameters allowed");
      const dash = new URL(http.public_origin);
      if (!dash.pathname.endsWith("/")) dash.pathname += "/";
      return json(200, {
        identity: identity.name,
        repositories: identityRepositories(identity, deps.repos),
        dashboard_url: dash.href,
      });
    }

    if (path === "/v1/reviews") {
      const q = query(url, ["repository", "state", "limit"]);
      if (!q) return badRequest("allowed parameters: repository, state, limit");
      const repository = q.get("repository");
      if (repository !== undefined && !REPO.test(repository)) return badRequest("repository must be owner/name");
      const state = q.get("state");
      if (state !== undefined && !REVIEW_STATES.includes(state as ReviewState)) return badRequest(`state must be one of ${REVIEW_STATES.join(", ")}`);
      const limitText = q.get("limit") ?? "20";
      const limit = /^\d{1,3}$/.test(limitText) ? Number(limitText) : NaN;
      if (!(limit >= 1 && limit <= 100)) return badRequest("limit must be 1..100");
      const readable = readableRepos(identity);
      const repositories = repository === undefined ? readable : readable.filter(r => r === repository);
      return json(200, { reviews: service.list({ repositories, state: state as ReviewState | undefined, limit }) });
    }

    if (path.startsWith("/v1/reviews/")) {
      let id: string;
      try { id = decodeURIComponent(path.slice("/v1/reviews/".length)); } catch { return notFound(); }
      if (!JOB_ID.test(id)) return notFound();
      const status = service.status(id);
      if (!status || !canRead(identity, status.repository)) return notFound();
      return json(200, status);
    }

    if (path === "/v1/refs") {
      const q = query(url, ["repository", "head_ref", "base_ref"]);
      if (!q) return badRequest("allowed parameters: repository, head_ref, base_ref");
      const repository = q.get("repository"), headRef = q.get("head_ref"), baseRef = q.get("base_ref");
      if (!repository || !REPO.test(repository)) return badRequest("repository must be owner/name");
      if (!headRef || !isPlainBranchName(headRef)) return badRequest("head_ref must be a plain branch name");
      if (!baseRef || !isPlainBranchName(baseRef)) return badRequest("base_ref must be a plain branch name");
      if (!canRead(identity, repository)) return notFound();
      const r = await service.resolveRefs({ repository, head_ref: headRef, base_ref: baseRef });
      if (r.kind === "unavailable") return notFound();
      if (r.kind === "unprocessable") return json(422, { error: "unprocessable", reason: r.reason });
      return json(200, { repository: r.repository, head_sha: r.head_sha, base_sha: r.base_sha, base_ref: r.base_ref, head_subject: r.head_subject });
    }

    return notFound();
  }

  async function browser(req: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    if (path === "/login" && req.method === "GET") {
      const m = url.searchParams.get("m");
      const notice: LoginNotice = m === "expired" || m === "signed-out" ? m : null;
      return html(200, renderLogin(notice), CSP_LOGIN);
    }
    if (path === "/login" && req.method === "POST") {
      if (!sameOrigin(req)) return new Response("Forbidden.", { status: 403, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
      const body = await readLimited(req, http.max_body_bytes);
      const token = body === null ? null : new URLSearchParams(body).get("token");
      const retryAfter = loginThrottle.retryAfterS();
      if (retryAfter > 0) return new Response("Too many failed sign-in attempts. Try again later.", { status: 429, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Retry-After": String(retryAfter) } });
      const identity = authenticate(identities, token);
      if (!identity) { loginThrottle.recordFailure(); return html(401, renderLogin("rejected"), CSP_LOGIN); }
      sessions.delete(cookie(req, cookieName));
      return redirect("/", { "Set-Cookie": setCookie(sessions.create(identity.name)) });
    }
    if (path === "/logout" && req.method === "POST") {
      if (!sameOrigin(req)) return new Response("Forbidden.", { status: 403, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
      sessions.delete(cookie(req, cookieName));
      return redirect("/login?m=signed-out", { "Set-Cookie": clearCookie });
    }
    if (req.method !== "GET") return new Response("Method not allowed.", { status: 405, headers: { "Content-Type": "text/plain; charset=utf-8", Allow: "GET" } });

    const identity = sessionIdentity(req);
    if (path === "/") {
      if (!identity) return redirect(cookie(req, cookieName) ? "/login?m=expired" : "/login", { "Set-Cookie": clearCookie });
      const repositories = readableRepos(identity);
      const jobs = await dashboardJobs(deps.queue, deps.workDir, repositories);
      return html(200, renderHtml(jobs, { name: identity.name, repositories }, now(), { query: url.search }), CSP_DASHBOARD);
    }
    const reportMatch = /^\/reviews\/([^/]+)$/.exec(path);
    if (reportMatch) {
      if (!identity) return redirect(cookie(req, cookieName) ? "/login?m=expired" : "/login", { "Set-Cookie": clearCookie });
      let id: string;
      try { id = decodeURIComponent(reportMatch[1]!); } catch { return plainNotFound(); }
      const status = JOB_ID.test(id) ? service.status(id) : null;
      if (!status || !canRead(identity, status.repository) || status.state !== "completed" || !status.result) return plainNotFound();
      return html(200, renderReportPage(status.result.review, reportMetaFromStatus(status, http.public_origin)), CSP_REPORT);
    }
    const m = /^\/reviews\/([^/]+)\/summary\.txt$/.exec(path);
    if (m) {
      if (!identity) return plainNotFound();
      let id: string;
      try { id = decodeURIComponent(m[1]!); } catch { return plainNotFound(); }
      const status = JOB_ID.test(id) ? service.status(id) : null;
      if (!status || !canRead(identity, status.repository) || status.state !== "completed" || !status.result) return plainNotFound();
      const job = deps.queue.get(id);
      const text = renderSummaryText({ ...status, completed_at: status.result.completed_at, publication: job?.publication_state ?? "none", title: job?.title ?? null, summary_markdown: status.result.summary_markdown });
      return new Response(text, {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "Content-Disposition": "inline",
          "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "Referrer-Policy": "no-referrer",
        },
      });
    }
    return plainNotFound();
  }

  return async req => {
    const url = new URL(req.url);
    let res: Response;
    try {
      // Requests must name the configured origin; anything else (DNS rebinding, stray vhosts) is refused untouched.
      if (url.host !== origin.host) res = new Response("Misdirected request.", { status: 421, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      else res = url.pathname.startsWith("/v1/") ? await api(req, url) : await browser(req, url);
    } catch (e) {
      deps.log?.(`http ${req.method} ${url.pathname}: ${(e as Error).message}`);
      res = url.pathname.startsWith("/v1/") ? json(500, { error: "internal" }) : new Response("Internal error.", { status: 500 });
    }
    return res;
  };
}

export function startHttpServer(deps: HttpServerDeps): { url: string; stop(): Promise<void> } {
  const handler = createHttpHandler(deps);
  const server = Bun.serve({
    hostname: deps.http.hostname,
    port: deps.http.port,
    maxRequestBodySize: deps.http.max_body_bytes,
    fetch: handler,
  });
  return { url: server.url.href, stop: () => server.stop() };
}
