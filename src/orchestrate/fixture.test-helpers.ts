import type { Candidate, ConsolidatedReport } from "../lib/types.ts";

export function cand(id: string, over: Partial<Candidate> = {}): Candidate {
  return {
    id,
    source: "lane",
    lane: "correctness",
    origin: "openai-codex/gpt-6-luna",
    severity: "HIGH",
    category: "correctness",
    confidence: "high",
    file: "svc/a.go",
    line: 10,
    title: `title ${id}`,
    problem: `problem ${id}`,
    evidence: "return nil",
    fix: `fix ${id}`,
    agent_prompt: `prompt ${id}`,
    ...over,
  };
}

/** Three script groups: G1 = [a, b], G2 = [c], G3 = [s] (static). */
export function report(): ConsolidatedReport {
  const candidates = [
    cand("a"),
    cand("b", { lane: "security", origin: "xai-oauth/grok-4.6" }),
    cand("c", { lane: "correctness", file: "svc/b.go", line: 20, evidence: "x := 1" }),
    cand("s", { source: "static", lane: "static", origin: "opengrep:rule-x", file: "svc/b.go", line: 30, evidence: "y := 2" }),
  ];
  return {
    schema_version: 1,
    job_id: "job-1",
    head_sha: "0".repeat(40),
    candidates,
    groups: [
      { id: "G1", members: ["a", "b"], file: "svc/a.go", line: 10, agreement: 2, lanes: ["correctness", "security"], evidence: "ok", in_diff: true },
      { id: "G2", members: ["c"], file: "svc/b.go", line: 20, agreement: 1, lanes: ["correctness"], evidence: "ok", in_diff: true },
      { id: "G3", members: ["s"], file: "svc/b.go", line: 30, agreement: 1, lanes: ["static"], evidence: "ok", in_diff: false },
    ],
    lanes: [
      { id: "correctness", model: "openai-codex/gpt-6-luna", status: "completed", findings: 2 },
      { id: "security", model: "xai-oauth/grok-4.6", status: "completed", findings: 1 },
    ],
  };
}
