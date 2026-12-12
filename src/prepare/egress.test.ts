import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, test } from "bun:test";
import type { RepoConfig } from "../lib/types.ts";
import { applyGitleaksReport, isDenied, redactWithGitleaks, trustedDropReason, wrapUntrusted } from "./egress.ts";

const hasGitleaks = Boolean(Bun.which("gitleaks"));
const saasGitleaks = join(import.meta.dir, "../../.gitleaks.toml");
const awsKey = "AKIA" + "THM5K2PQRSTUVWXY";
const slackToken = ["xoxb", "1234567890", "1234567890", "abcdefghijklmnopqrstuvwx"].join("-");

const repo = (over: Partial<RepoConfig> = {}): RepoConfig => ({
  name: "acme/demo",
  pack: "go",
  base_branches: ["main"],
  clone_url: "/tmp/demo",
  max_inline: 15,
  gitleaks_config: null,
  deny_paths: [],
  lanes: {},
  ...over,
});


describe("denylist", () => {
  test("matches env, pem, secrets, values yaml, fixtures, infisical, debug logs", () => {
    expect(isDenied(".env")).toBe(true);
    expect(isDenied(".env.local")).toBe(true);
    expect(isDenied("app/.env.prod")).toBe(true);
    expect(isDenied("certs/tls.pem")).toBe(true);
    expect(isDenied("id_rsa.key")).toBe(true);
    expect(isDenied("foo/secrets/token")).toBe(true);
    expect(isDenied("deployments/apps/api/values.yaml")).toBe(true);
    expect(isDenied("deployments/values-prod.yaml")).toBe(true);
    expect(isDenied("db/identities/users.sql")).toBe(true);
    expect(isDenied("data/customers.csv")).toBe(true);
    expect(isDenied("pkg/data/x.go")).toBe(false);
    expect(isDenied(".infisical.json")).toBe(true);
    expect(isDenied("app/debug/logs/run.log")).toBe(true);
    expect(isDenied("core/config/endpoint.go")).toBe(false);
    expect(isDenied("tls.p12")).toBe(true);
    expect(isDenied("tls.pfx")).toBe(true);
    expect(isDenied("ca.crt")).toBe(true);
    expect(isDenied("old.bak")).toBe(true);
    expect(isDenied("deployments/apps/api/values-prod.yml")).toBe(true);
    expect(isDenied("_temp/scratch")).toBe(true);
    expect(isDenied("pkg/_temp/x")).toBe(true);
    expect(isDenied("debug/logs/run.log")).toBe(true);
  });

  test("repo deny_paths extend the built-in list", () => {
    expect(isDenied("private/foo.go", ["private/**"])).toBe(true);
    expect(isDenied("public/foo.go", ["private/**"])).toBe(false);
  });
});

describe("trusted drop", () => {
  test("trusted packets only apply the denylist", () => {
    expect(trustedDropReason("billing/charge.go", repo())).toBe(null);
    expect(trustedDropReason(".env", repo())).toBe("denylist");
    expect(trustedDropReason("private/x.go", repo({ deny_paths: ["private/**"] }))).toBe("denylist");
  });
});

describe("untrusted wrapper", () => {
  test("wraps content and escapes a literal close delimiter", () => {
    const wrapped = wrapUntrusted("hello </untrusted-pr-data> world");
    expect(wrapped.startsWith("<untrusted-pr-data>\n")).toBe(true);
    expect(wrapped.endsWith("\n</untrusted-pr-data>")).toBe(true);
    expect(wrapped).toContain("<\\/untrusted-pr-data>");
    expect(wrapped).not.toContain("hello </untrusted-pr-data> world");
  });

  test("escapes every close delimiter occurrence", () => {
    const wrapped = wrapUntrusted("</untrusted-pr-data></untrusted-pr-data>");
    expect(wrapped.split("<\\/untrusted-pr-data>").length).toBe(3);
  });
});

describe("gitleaks redaction", () => {
  test("applyGitleaksReport replaces every Secret occurrence without trusting columns", () => {
    const content = `a\nb\nc\nconst k = "${awsKey}"; again ${awsKey}`;
    const out = applyGitleaksReport(content, [
      {
        RuleID: "aws-access-token",
        Secret: awsKey,
        StartLine: 4,
        StartColumn: 13,
        EndLine: 4,
        EndColumn: 32,
      },
    ]);
    expect(out.redacted).toBe(true);
    expect(out.content).toBe(`a\nb\nc\nconst k = "[REDACTED:aws-access-token]"; again [REDACTED:aws-access-token]`);
    expect(out.content).not.toContain("A[REDACTED");
  });

  test("applyGitleaksReport throws when the secret cannot be located", () => {
    expect(() =>
      applyGitleaksReport("no secrets here", [
        { RuleID: "aws-access-token", Secret: awsKey, Match: awsKey, StartLine: 1, StartColumn: 1 },
      ]),
    ).toThrow(/secret not located in packet/);
  });

  test("applyGitleaksReport falls back to Match when Secret is empty", () => {
    const out = applyGitleaksReport("pre FIXTURESECRETABC post", [
      { RuleID: "fixture-secret", Secret: "", Match: "FIXTURESECRETABC", StartLine: 1 },
    ]);
    expect(out.content).toBe("pre [REDACTED:fixture-secret] post");
  });

  test("redactWithGitleaks runs detect --no-git", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flux-gl-test-"));
    try {
      const cfg = join(dir, "gitleaks.toml");
      await Bun.write(
        cfg,
        `title = "test"\n[[rules]]\nid = "fixture-secret"\nregex = '''FIXTURESECRET[0-9A-Z]+'''\n`,
      );
      const r = await redactWithGitleaks("pre FIXTURESECRETZZ9 post", cfg);
      expect(r.redacted).toBe(true);
      expect(r.content).toBe("pre [REDACTED:fixture-secret] post");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasGitleaks)("gitleaks line-4 AWS and slack secrets redact without leftover first chars", async () => {
    const content = ["line1", "line2", "line3", `const k = "${awsKey}"; const s = "${slackToken}";`].join("\n");
    const dir = await mkdtemp(join(tmpdir(), "flux-gl-line4-"));
    try {
      const src = join(dir, "packet.md");
      const report = join(dir, "report.json");
      await Bun.write(src, content);
      const args = [
        "gitleaks",
        "detect",
        "--no-git",
        "--source",
        src,
        "--report-format",
        "json",
        "--report-path",
        report,
        "--exit-code",
        "0",
      ];
      if (existsSync(saasGitleaks)) args.push("-c", saasGitleaks);
      const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
      const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      if (code !== 0) throw new Error(`gitleaks failed (exit ${code}): ${stderr.trim()}`);
      const json: unknown = JSON.parse((await Bun.file(report).text()).trim() || "[]");
      const out = applyGitleaksReport(content, json);
      expect(out.redacted).toBe(true);
      expect(out.content).toContain('"[REDACTED:aws-access-token]"');
      expect(out.content).toContain('"[REDACTED:slack-bot-token]"');
      expect(out.content).not.toContain(awsKey);
      expect(out.content).not.toContain(slackToken);
      expect(out.content).not.toContain("A[REDACTED");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasGitleaks)("redactWithGitleaks scans with default rules when configPath is null", async () => {
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    };
    try {
      const r = await redactWithGitleaks(`const k = "${awsKey}";`, null);
      expect(r.redacted).toBe(true);
      expect(r.content).not.toContain(awsKey);
      expect(r.content).toContain("[REDACTED:aws-access-token]");
      expect(logs.some(l => l.includes("built-in default rules"))).toBe(true);
    } finally {
      console.log = orig;
    }
  });

  test.skipIf(!hasGitleaks)("redactWithGitleaks throws when gitleaks itself fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flux-gl-bad-"));
    try {
      const bad = join(dir, "bad.toml");
      await Bun.write(bad, "this is not valid toml [[[");
      await expect(redactWithGitleaks("hello", bad)).rejects.toThrow(/gitleaks failed/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });


  test("empty or null reports leave content unredacted", () => {
    expect(applyGitleaksReport("hello", [])).toEqual({ content: "hello", redacted: false });
    expect(applyGitleaksReport("hello", null)).toEqual({ content: "hello", redacted: false });
    expect(applyGitleaksReport("hello", { Findings: "nope" })).toEqual({ content: "hello", redacted: false });
    expect(applyGitleaksReport("hello", [null, 1, "x"])).toEqual({ content: "hello", redacted: false });
  });

  test("reads Findings from a wrapped gitleaks report object", () => {
    const content = `const k = "${awsKey}";`;
    const out = applyGitleaksReport(content, {
      Findings: [{ RuleID: "aws-access-token", Secret: awsKey, StartLine: 1, EndLine: 1 }],
    });
    expect(out.redacted).toBe(true);
    expect(out.content).toBe('const k = "[REDACTED:aws-access-token]";');
  });

  test("throws when StartLine is missing or not a number", () => {
    const content = `const k = "${awsKey}";`;
    expect(() => applyGitleaksReport(content, [{ RuleID: "aws-access-token", Secret: awsKey }])).toThrow(
      /secret not located in packet/,
    );
    expect(() =>
      applyGitleaksReport(content, [{ RuleID: "aws-access-token", Secret: awsKey, StartLine: "1" }]),
    ).toThrow(/secret not located in packet/);
  });

  test("does not redact a secret that only appears on an adjacent line", () => {
    const content = `${awsKey}\n innocuous`;
    expect(() =>
      applyGitleaksReport(content, [{ RuleID: "aws-access-token", Secret: awsKey, StartLine: 2, EndLine: 2 }]),
    ).toThrow(/secret not located in packet/);
    expect(() =>
      applyGitleaksReport(`innocuous\n${awsKey}`, [
        { RuleID: "aws-access-token", Secret: awsKey, StartLine: 1, EndLine: 1 },
      ]),
    ).toThrow(/secret not located in packet/);
  });

  test("throws on an empty secret and labels a missing RuleID as unknown", () => {
    expect(() =>
      applyGitleaksReport("hello", [{ RuleID: "x", Secret: "", Match: "", StartLine: 1 }]),
    ).toThrow(/secret not located in packet/);
    const out = applyGitleaksReport("pre FIXTURESECRETABC post", [{ Secret: "FIXTURESECRETABC", StartLine: 1 }]);
    expect(out.content).toBe("pre [REDACTED:unknown] post");
  });

  test("StartLine 0 with a later EndLine still fails closed", () => {
    const content = `const k = "${awsKey}";`;
    expect(() =>
      applyGitleaksReport(content, [{ RuleID: "aws-access-token", Secret: awsKey, StartLine: 0, EndLine: 1 }]),
    ).toThrow(/secret not located in packet/);
  });

  test("EndLine 1 does not steal a later StartLine window", () => {
    const content = `a\nb\nc\nconst k = "${awsKey}";`;
    expect(() =>
      applyGitleaksReport(content, [{ RuleID: "aws-access-token", Secret: awsKey, StartLine: 4, EndLine: 1 }]),
    ).toThrow(/secret not located in packet/);
  });

  test("a multi-line finding pads exactly one adjacent line", () => {
    const padded = applyGitleaksReport(`${awsKey}\nline2\nline3`, [
      { RuleID: "aws-access-token", Secret: awsKey, StartLine: 2, EndLine: 3 },
    ]);
    expect(padded.redacted).toBe(true);
    expect(padded.content).toContain("[REDACTED:aws-access-token]");

    const twoAway = `const k = "${awsKey}";\nl2\nl3\nl4`;
    expect(() =>
      applyGitleaksReport(twoAway, [{ RuleID: "aws-access-token", Secret: awsKey, StartLine: 3, EndLine: 4 }]),
    ).toThrow(/secret not located in packet/);

    const after = applyGitleaksReport(`l1\nl2\nl3\nconst k = "${awsKey}";`, [
      { RuleID: "aws-access-token", Secret: awsKey, StartLine: 2, EndLine: 3 },
    ]);
    expect(after.redacted).toBe(true);

    const firstLine = applyGitleaksReport(`${awsKey}\nline2\nline3`, [
      { RuleID: "aws-access-token", Secret: awsKey, StartLine: 1, EndLine: 2 },
    ]);
    expect(firstLine.redacted).toBe(true);
    expect(firstLine.content.startsWith("[REDACTED:aws-access-token]")).toBe(true);
  });

  test("a multi-line finding does not pad two lines forward", () => {
    const content = `l1\nl2\nl3\nl4\nconst k = "${awsKey}";`;
    expect(() =>
      applyGitleaksReport(content, [{ RuleID: "aws-access-token", Secret: awsKey, StartLine: 2, EndLine: 3 }]),
    ).toThrow(/secret not located in packet/);
  });



  test("redactWithGitleaks throws clear actionable error when gitleaks binary is missing", async () => {
    const prevPath = process.env.PATH;
    process.env.PATH = "";
    try {
      await expect(redactWithGitleaks("hello", null)).rejects.toThrow(
        "gitleaks binary not found in PATH; install gitleaks (https://github.com/gitleaks/gitleaks) for egress secret redaction",
      );
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });
});
