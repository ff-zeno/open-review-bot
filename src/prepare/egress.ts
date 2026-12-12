import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RepoConfig } from "../lib/types.ts";
import { matchesAny } from "./match.ts";

/** Built-in path denylist plus the packet-builder sensitive-path set. */
export const BUILTIN_DENY: string[] = [
  ".env*",
  "**/secrets/**",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.crt",
  "*.bak",
  "deployments/**/values*.yaml",
  "deployments/**/values*.yml",
  "db/identities/**",
  "data/**",
  ".infisical.json",
  "debug/logs/**",
  "**/debug/logs/**",
  "_temp/**",
  "**/_temp/**",
];

const UNTRUSTED_OPEN = "<untrusted-pr-data>";
const UNTRUSTED_CLOSE = "</untrusted-pr-data>";
const UNTRUSTED_ESCAPED = "<\\/untrusted-pr-data>";

export function wrapUntrusted(content: string): string {
  return `${UNTRUSTED_OPEN}\n${content.replaceAll(UNTRUSTED_CLOSE, UNTRUSTED_ESCAPED)}\n${UNTRUSTED_CLOSE}`;
}

export function isDenied(path: string, denyPaths: readonly string[] = []): boolean {
  return matchesAny(path, BUILTIN_DENY) || matchesAny(path, denyPaths);
}



export function trustedDropReason(path: string, repo: RepoConfig): string | null {
  return isDenied(path, repo.deny_paths) ? "denylist" : null;
}

function findingsList(report: unknown): unknown[] {
  if (Array.isArray(report)) return report;
  if (report && typeof report === "object" && "Findings" in report && Array.isArray(report.Findings)) {
    return report.Findings;
  }
  return [];
}

function strField(obj: object, key: string): string {
  if (!(key in obj)) return "";
  const v = obj[key as keyof typeof obj];
  return typeof v === "string" ? v : "";
}

function numField(obj: object, key: string): number {
  if (!(key in obj)) return 0;
  const v = obj[key as keyof typeof obj];
  return typeof v === "number" ? v : 0;
}

function secretInReportedLines(content: string, secret: string, startLine: number, endLine: number): boolean {
  if (secret.length === 0 || startLine < 1) return false;
  const lines = content.split("\n");
  const last = endLine > 0 ? endLine : startLine;
  const multi = last > startLine || secret.includes("\n");
  const from = Math.max(1, startLine - (multi ? 1 : 0));
  const to = Math.min(lines.length, last + (multi ? 1 : 0));
  return lines.slice(from - 1, to).join("\n").includes(secret);
}

export function applyGitleaksReport(content: string, report: unknown): { content: string; redacted: boolean } {
  const findings = findingsList(report);
  if (findings.length === 0) return { content, redacted: false };
  const replacements: { secret: string; rule: string }[] = [];
  for (const item of findings) {
    if (!item || typeof item !== "object") continue;
    const rule = strField(item, "RuleID") || strField(item, "ruleId") || "unknown";
    const secret = strField(item, "Secret") || strField(item, "Match");
    const startLine = numField(item, "StartLine");
    const endLine = numField(item, "EndLine");
    if (!secretInReportedLines(content, secret, startLine, endLine)) {
      throw new Error(`gitleaks finding ${rule}: secret not located in packet`);
    }
    replacements.push({ secret, rule });
  }
  if (replacements.length === 0) return { content, redacted: false };
  replacements.sort((a, b) => b.secret.length - a.secret.length);
  const seen: Record<string, true> = {};
  let out = content;
  for (const r of replacements) {
    if (seen[r.secret]) continue;
    seen[r.secret] = true;
    out = out.replaceAll(r.secret, `[REDACTED:${r.rule}]`);
  }
  return { content: out, redacted: true };
}

export async function redactWithGitleaks(
  content: string,
  configPath: string | null,
): Promise<{ content: string; redacted: boolean }> {
  const dir = await mkdtemp(join(tmpdir(), "open-review-bot-gl-"));
  const src = join(dir, "packet.md");
  const report = join(dir, "report.json");
  try {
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
    if (configPath) args.push("-c", configPath);
    else console.log("gitleaks: no config loaded, using built-in default rules");
    let stderr = "";
    let code = 0;
    try {
      const proc = Bun.spawn(args, { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
      [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        throw new Error("gitleaks binary not found in PATH; install gitleaks (https://github.com/gitleaks/gitleaks) for egress secret redaction");
      }
      throw err;
    }
    if (code !== 0) throw new Error(`gitleaks failed (exit ${code}): ${stderr.trim()}`);
    let json: unknown = [];
    if (existsSync(report)) {
      const text = (await Bun.file(report).text()).trim();
      if (text) json = JSON.parse(text);
    }
    return applyGitleaksReport(content, json);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
