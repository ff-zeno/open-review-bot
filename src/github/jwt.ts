import { sign } from "node:crypto";

const HEADER = { alg: "RS256", typ: "JWT" } as const;

export function normalizePem(pem: string): string {
  const trimmed = pem.trim();
  if (trimmed.includes("-----BEGIN") && !trimmed.includes("\n") && trimmed.includes("\\n")) {
    return trimmed.replace(/\\n/g, "\n");
  }
  return trimmed;
}

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** GitHub App JWT (RS256). `nowMs` is epoch milliseconds; iat is skewed 30s back, exp is 9 minutes after iat. */
export function createAppJwt(appId: string, privateKeyPem: string, nowMs = Date.now()): string {
  const nowSec = Math.floor(nowMs / 1000);
  const iat = nowSec - 30;
  const exp = iat + 9 * 60;
  const iss = /^\d+$/.test(appId) ? Number(appId) : appId;
  const unsigned = `${b64url(HEADER)}.${b64url({ iat, exp, iss })}`;
  const sig = sign("RSA-SHA256", Buffer.from(unsigned), normalizePem(privateKeyPem));
  return `${unsigned}.${sig.toString("base64url")}`;
}

export function decodeJwt(token: string): { header: unknown; payload: unknown; signature: Buffer } {
  const [h, p, s] = token.split(".");
  if (!h || !p || !s) throw new Error("invalid JWT");
  return {
    header: JSON.parse(Buffer.from(h, "base64url").toString()),
    payload: JSON.parse(Buffer.from(p, "base64url").toString()),
    signature: Buffer.from(s, "base64url"),
  };
}
