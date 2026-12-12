import { randomBytes, timingSafeEqual } from "node:crypto";
import { sha256Hex } from "../lib/config.ts";
import type { Identity } from "../lib/types.ts";

/**
 * Resolve a bearer token to its identity. Every configured hash is compared in constant time,
 * and the loop never exits early, so timing does not reveal which entry (if any) matched.
 */
export function authenticate(identities: readonly Identity[], token: string | null): Identity | null {
  if (!token) return null;
  const presented = Buffer.from(sha256Hex(token), "hex");
  let match: Identity | null = null;
  for (const identity of identities) {
    const expected = Buffer.from(identity.token_sha256, "hex");
    if (expected.length === presented.length && timingSafeEqual(expected, presented) && match === null) match = identity;
  }
  return match;
}

/** `Authorization: Bearer <token>`; anything else is no credential. Identity headers are never consulted. */
export function bearerToken(header: string | null): string | null {
  const m = header?.match(/^Bearer ([\x21-\x7e]+)$/);
  return m ? m[1]! : null;
}

export function readableRepos(identity: Identity): string[] {
  return Object.entries(identity.repos).filter(([, p]) => p.read).map(([repo]) => repo).sort();
}

export function canRead(identity: Identity, repo: string): boolean {
  return identity.repos[repo]?.read === true;
}

/** Submission needs read on the same repository; submit alone grants nothing. */
export function canSubmit(identity: Identity, repo: string): boolean {
  const p = identity.repos[repo];
  return p?.read === true && p.submit === true;
}

/** Readable repositories with submit flag and that repo's configured review base branches. */
export function identityRepositories(
  identity: Identity,
  repos: ReadonlyMap<string, { base_branches: readonly string[] }>,
): Array<{ repository: string; can_submit: boolean; base_refs: string[] }> {
  return readableRepos(identity).map(repository => ({
    repository,
    can_submit: canSubmit(identity, repository),
    base_refs: [...(repos.get(repository)?.base_branches ?? [])],
  }));
}

type Session = { identity: string; expires: number };

/**
 * In-memory browser sessions keyed by the SHA-256 of a random id. The cookie carries the id; the server keeps only its
 * hash and the identity name, never the access token. A daemon restart signs everyone out.
 */
export class SessionStore {
  static readonly MAX_SESSIONS = 1000;
  private readonly sessions = new Map<string, Session>();
  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
    private readonly maxSessions = SessionStore.MAX_SESSIONS,
  ) {}

  create(identity: string): string {
    this.sweep();
    // Map preserves insertion order, so the first key is the oldest session.
    while (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next();
      if (oldest.done) break;
      this.sessions.delete(oldest.value);
    }
    const id = randomBytes(32).toString("base64url");
    this.sessions.set(sha256Hex(id), { identity, expires: this.now() + this.ttlMs });
    return id;
  }

  /** Identity name for a live session; expired sessions are dropped. */
  lookup(id: string | null): string | null {
    if (!id) return null;
    const key = sha256Hex(id);
    const s = this.sessions.get(key);
    if (!s) return null;
    if (s.expires <= this.now()) {
      this.sessions.delete(key);
      return null;
    }
    return s.identity;
  }

  delete(id: string | null): void {
    if (id) this.sessions.delete(sha256Hex(id));
  }

  private sweep(): void {
    const t = this.now();
    for (const [k, s] of this.sessions) if (s.expires <= t) this.sessions.delete(k);
  }
}

/**
 * Sliding-window limiter for failed browser logins. The daemon sits behind a proxy and cannot trust a client address,
 * so the window is global: after `max` failures within `windowMs`, every login attempt waits until the oldest failure expires.
 */
export class LoginThrottle {
  private failures: number[] = [];
  constructor(
    private readonly now: () => number = Date.now,
    private readonly max = 10,
    private readonly windowMs = 60_000,
  ) {}

  /** Seconds until another attempt is allowed; 0 when allowed now. */
  retryAfterS(): number {
    const t = this.now();
    this.failures = this.failures.filter(f => f > t - this.windowMs);
    if (this.failures.length < this.max) return 0;
    return Math.max(1, Math.ceil((this.failures[0]! + this.windowMs - t) / 1000));
  }

  recordFailure(): void {
    this.failures.push(this.now());
    if (this.failures.length > this.max) this.failures.shift();
  }
}
