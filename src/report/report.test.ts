import { describe, expect, test } from "bun:test";
import type { Review } from "../lib/types.ts";
import {
  buildReportModel,
  buildTriageModel,
  defaultTriagePath,
  renderReportPage,
  renderTriageHtml,
  renderTriagePage,
  type ReportMeta,
} from "./index.ts";

function sampleReview(overrides: Partial<Review> = {}): Review {
  return {
    schema_version: 1,
    job_id: "job-123",
    head_sha: "abcdef1234567890",
    walkthrough: ["Updated `src/app.ts` to validate input."],
    lanes: [{ id: "correctness", status: "completed", raw_findings: 2 }],
    findings: [
      {
        priority: "P1",
        category: "correctness",
        effort: "moderate",
        file: "src/app.ts",
        line: 42,
        title: "Missing null guard on payload",
        body: "Reading `payload.id` crashes when `payload` is null. Trigger: empty POST body.",
        fix: "Check `if (!payload)` before accessing `payload.id`.",
        evidence: "const id = payload.id;",
        agent_prompt: "Add a null check for payload in src/app.ts:42.",
        lanes: ["correctness"],
        verifier: "confirmed",
      },
      {
        priority: "P3",
        category: "hygiene",
        effort: "quick",
        file: "src/util.ts",
        line: 7,
        title: "Prefer const over let",
        body: "Variable is never reassigned.",
        fix: "Change `let` to `const`.",
        evidence: "let n = 1;",
        agent_prompt: "Replace let with const in src/util.ts:7.",
        lanes: ["style"],
        verifier: "not_run",
      },
    ],
    dropped: [],
    ...overrides,
  };
}

const sampleMeta: ReportMeta = {
  repository: "acme/service",
  kind: "pre_pr",
  pull_request: null,
  title: "Validate input payload",
  head_sha: "abcdef1234567890",
  base_sha: "1111111222222222",
  requested_by: "alice",
  completed_at: "2026-12-11T10:00:00.000Z",
  report_url: "https://review.example.test/reviews/job-123",
};

describe("report model", () => {
  test("defaultTriagePath uses .open-review-bot directory", () => {
    expect(defaultTriagePath("/tmp/project/", "job-123")).toBe("/tmp/project/.open-review-bot/triage-job-123.html");
  });

  test("buildTriageModel structures findings, counts, verdict, and metadata", () => {
    const r = sampleReview();
    const model = buildTriageModel(r, sampleMeta);

    expect(model.schema_version).toBe(1);
    expect(model.job_id).toBe("job-123");
    expect(model.repository).toBe("acme/service");
    expect(model.report_url).toBe("https://review.example.test/reviews/job-123");
    expect(model.counts).toEqual({ P0: 0, P1: 1, P2: 0, P3: 1 });
    expect(model.verdict).toContain("1 finding needs attention");
    expect(model.needs_attention).toHaveLength(1);
    expect(model.needs_attention[0]).toMatchObject({
      id: "F001",
      priority: "P1",
      minor: false,
      file: "src/app.ts",
      line: 42,
      title: "Missing null guard on payload",
      fix: "Check `if (!payload)` before accessing `payload.id`.",
      agent_prompt: "Add a null check for payload in src/app.ts:42.",
      verifier: "confirmed",
    });
    expect(model.minor).toHaveLength(1);
    expect(model.minor[0]).toMatchObject({
      id: "F002",
      priority: "P3",
      minor: true,
      file: "src/util.ts",
      line: 7,
    });
    expect(model.findings.map(f => f.id)).toEqual(["F001", "F002"]);
    expect(model.walkthrough).toEqual(r.walkthrough);
  });

  test("buildTriageModel works without metadata", () => {
    const r = sampleReview({ findings: [] });
    const model = buildTriageModel(r);
    expect(model.job_id).toBe("job-123");
    expect(model.repository).toBeNull();
    expect(model.report_url).toBeNull();
    expect(model.needs_attention).toEqual([]);
    expect(model.minor).toEqual([]);
    expect(model.findings).toEqual([]);
    expect(model.verdict).toBe("No findings.");
    expect(buildReportModel(r).items).toEqual([]);
  });
});

describe("standalone triage HTML", () => {
  test("renderTriageHtml has zero legacy viewer or flux-triage references and supports standalone export", () => {
    const html = renderTriageHtml(sampleReview(), sampleMeta);
    const legacyViewer = ["lav", "ish"].join("");
    expect(renderTriagePage).toBe(renderTriageHtml);

    expect(html.toLowerCase()).not.toContain(legacyViewer);
    expect(html).not.toContain("flux-triage");
    expect(html).not.toContain(`Open with ${legacyViewer}-axi`);
    expect(html).not.toContain(`Not connected to ${["Lav", "ish"].join("")}`);
    expect(html).not.toContain('id="guard"');

    expect(html).toContain('id="submit"');
    expect(html).toContain("Export decisions");
    expect(html).toContain('id="export-panel"');
    expect(html).toContain('id="export-json"');
    expect(html).toContain('id="export-copy"');
    expect(html).toContain('id="export-download"');
    expect(html).toContain("open-review-bot-triage:");
    expect(html).toContain("F001");
    expect(html).toContain("F002");

    // Verify embedded #triage-data JSON parses cleanly.
    const dataStart = html.indexOf(">", html.indexOf('id="triage-data"')) + 1;
    const dataEnd = html.indexOf("</script>", dataStart);
    const embedded = JSON.parse(html.slice(dataStart, dataEnd));
    expect(embedded.job_id).toBe("job-123");
    expect(embedded.findings).toHaveLength(2);

    // Verify every inline JS <script> (excluding application/json) has valid JS syntax.
    const scripts = [...html.matchAll(/<script(?:\s+type="([^"]*)")?>([\s\S]*?)<\/script>/g)];
    const jsScripts = scripts.filter(m => m[1] !== "application/json");
    expect(jsScripts.length).toBeGreaterThanOrEqual(2);
    for (const m of jsScripts) {
      expect(() => new Function(m[2]!)).not.toThrow();
    }
  });

  test("renderTriageHtml handles empty and minor-only reviews", () => {
    const emptyHtml = renderTriageHtml(sampleReview({ findings: [] }), sampleMeta);
    const legacyViewer = ["lav", "ish"].join("");
    expect(emptyHtml).toContain("No findings");
    expect(emptyHtml.toLowerCase()).not.toContain(legacyViewer);

    const minorOnlyHtml = renderTriageHtml(
      sampleReview({ findings: [sampleReview().findings[1]!] }),
      sampleMeta,
    );
    expect(minorOnlyHtml).toContain("1 minor findings");
    expect(minorOnlyHtml).toContain("minor-fix");
    expect(minorOnlyHtml.toLowerCase()).not.toContain(legacyViewer);

    const reportHtml = renderReportPage(sampleReview(), sampleMeta);
    expect(reportHtml.toLowerCase()).not.toContain(legacyViewer);
  });
});
