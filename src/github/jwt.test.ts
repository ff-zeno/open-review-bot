import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createAppJwt, decodeJwt, normalizePem } from "./jwt.ts";

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

describe("createAppJwt", () => {
  test("RS256 JWT verifies and carries GitHub claims", () => {
    const nowMs = Date.parse("2026-04-01T12:00:00.000Z");
    const token = createAppJwt("4242", privateKey, nowMs);
    const { header, payload, signature } = decodeJwt(token);
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    const p = payload as { iat: number; exp: number; iss: number };
    expect(p.iss).toBe(4242);
    expect(p.iat).toBe(Math.floor(nowMs / 1000) - 30);
    expect(p.exp - p.iat).toBe(9 * 60);
    const [h, body] = token.split(".");
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${body}`), publicKey, signature)).toBe(true);
  });

  test("normalizes single-line PEM with escaped newlines", () => {
    const escaped = privateKey.replace(/\n/g, "\\n");
    expect(normalizePem(escaped)).toContain("\n");
    const token = createAppJwt("1", escaped, Date.parse("2026-04-01T00:00:00.000Z"));
    const { signature } = decodeJwt(token);
    const [h, body] = token.split(".");
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${body}`), publicKey, signature)).toBe(true);
  });
});
