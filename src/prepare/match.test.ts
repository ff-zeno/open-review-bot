import { describe, expect, test } from "bun:test";
import { matchGlob, matchesAny, normalizeRepoPath } from "./match.ts";

describe("normalizeRepoPath", () => {
  test("converts backslashes and strips a leading ./", () => {
    expect(normalizeRepoPath(".\\src\\a.ts")).toBe("src/a.ts");
    expect(normalizeRepoPath("./src/a.ts")).toBe("src/a.ts");
    expect(normalizeRepoPath("src/a.ts")).toBe("src/a.ts");
  });
});

describe("matchGlob", () => {
  test("* matches one path segment only", () => {
    expect(matchGlob("tls.pem", "*.pem")).toBe(true);
    expect(matchGlob("certs/tls.pem", "*.pem")).toBe(true);
    expect(matchGlob("tls.pem.bak", "*.pem")).toBe(false);
    expect(matchGlob("tlspem", "*.pem")).toBe(false);
    expect(matchGlob("a/b/c.pem", "*.pem")).toBe(true);
    expect(matchGlob("a/b/c.pem", "a/*.pem")).toBe(false);
    expect(matchGlob("a/c.pem", "a/*.pem")).toBe(true);
  });

  test("** matches across directories", () => {
    expect(matchGlob("deployments/apps/api/values.yaml", "deployments/**/values*.yaml")).toBe(true);
    expect(matchGlob("deployments/values.yaml", "deployments/**/values*.yaml")).toBe(true);
    expect(matchGlob("other/values.yaml", "deployments/**/values*.yaml")).toBe(false);
    expect(matchGlob("secrets/token", "**/secrets/**")).toBe(true);
    expect(matchGlob("foo/secrets/x", "**/secrets/**")).toBe(true);
  });

  test("a trailing ** matches nested paths", () => {
    expect(matchGlob("src/a/b.ts", "src/**")).toBe(true);
    expect(matchGlob("a/b", "**")).toBe(true);
  });

  test("** does not skip the next literal character", () => {
    expect(matchGlob("foobar", "foo**bar")).toBe(true);
    expect(matchGlob("fooar", "foo**bar")).toBe(false);
  });

  test("? matches a single non-slash character", () => {
    expect(matchGlob("a.ts", "?.ts")).toBe(true);
    expect(matchGlob("ab.ts", "?.ts")).toBe(false);
    expect(matchGlob("a/b.ts", "?/b.ts")).toBe(true);
    expect(matchGlob("ab/b.ts", "?/b.ts")).toBe(false);
    expect(matchGlob("a/x/b.ts", "?/b.ts")).toBe(false);
  });
  test("patterns without a slash also match at any depth", () => {
    expect(matchGlob("pkg/id_rsa.key", "*.key")).toBe(true);
    expect(matchGlob("id_rsa.key", "*.key")).toBe(true);
  });

  test("patterns with a slash do not get an implicit **/ prefix", () => {
    expect(matchGlob("values.yaml", "deployments/**/values*.yaml")).toBe(false);
    expect(matchGlob("nested/deployments/values.yaml", "deployments/**/values*.yaml")).toBe(false);
  });

  test("regex metacharacters in the pattern are literal", () => {
    expect(matchGlob("file.ts", "file.ts")).toBe(true);
    expect(matchGlob("fileXts", "file.ts")).toBe(false);
    expect(matchGlob("src/a.ts", "src/a.ts")).toBe(true);
  });
});

describe("matchesAny", () => {
  test("true if any pattern matches, false for none or an empty list", () => {
    expect(matchesAny("a.go", ["**/*.ts", "**/*.go"])).toBe(true);
    expect(matchesAny("a.go", ["**/*.ts"])).toBe(false);
    expect(matchesAny("a.go", [])).toBe(false);
  });
});
