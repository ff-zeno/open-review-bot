import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { fingerprint } from "./fingerprint.ts";

function expected(file: string, bucket: string, title: string): string {
  const norm = title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return createHash("sha256").update(`${file}|${bucket}|${norm}`).digest("hex").slice(0, 12);
}

describe("fingerprint", () => {
  test("lines 1 and 7 share bucket 0; line 8 is bucket 1", () => {
    const a = fingerprint("src/a.ts", 1, "Missing owner filter");
    const b = fingerprint("src/a.ts", 7, "Missing owner filter");
    const c = fingerprint("src/a.ts", 8, "Missing owner filter");
    expect(a).toBe(b);
    expect(a).toBe(expected("src/a.ts", "0", "Missing owner filter"));
    expect(c).toBe(expected("src/a.ts", "1", "Missing owner filter"));
    expect(c).not.toBe(a);
  });

  test("line 14 is still bucket 1; line 15 is bucket 2", () => {
    expect(fingerprint("src/a.ts", 14, "t")).toBe(expected("src/a.ts", "1", "t"));
    expect(fingerprint("src/a.ts", 15, "t")).toBe(expected("src/a.ts", "2", "t"));
    expect(fingerprint("src/a.ts", 14, "t")).not.toBe(fingerprint("src/a.ts", 15, "t"));
  });

  test("null line uses '-' bucket", () => {
    expect(fingerprint("src/a.ts", null, "Title")).toBe(expected("src/a.ts", "-", "Title"));
    expect(fingerprint("src/a.ts", null, "Title")).not.toBe(fingerprint("src/a.ts", 1, "Title"));
  });

  test("normalizes title: lowercase, non-alphanumerics to one space, trim", () => {
    const a = fingerprint("f", 1, "  Hello, World!! ");
    const b = fingerprint("f", 1, "hello world");
    const c = fingerprint("f", 1, "HELLO---WORLD");
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(a).toBe(expected("f", "0", "hello world"));
  });

  test("underscore is a separator", () => {
    expect(fingerprint("f", 1, "foo_bar")).toBe(expected("f", "0", "foo bar"));
    expect(fingerprint("f", 1, "foo_bar")).not.toBe(fingerprint("f", 1, "foobar"));
  });

  test("digits stay in the normalized title", () => {
    expect(fingerprint("f", 1, "bug 2")).not.toBe(fingerprint("f", 1, "bug"));
    expect(fingerprint("f", 1, "CVE-9")).not.toBe(fingerprint("f", 1, "CVE-"));
    expect(fingerprint("f", 1, "bug 2")).toBe(expected("f", "0", "bug 2"));
  });

  test("returns 12 lowercase hex chars and is stable", () => {
    const fp = fingerprint("pkg/x.go", 42, "Race on close");
    expect(fp).toMatch(/^[0-9a-f]{12}$/);
    expect(fingerprint("pkg/x.go", 42, "Race on close")).toBe(fp);
  });

  test("file path is not normalized", () => {
    expect(fingerprint("Src/A.ts", 1, "t")).not.toBe(fingerprint("src/a.ts", 1, "t"));
  });
});
