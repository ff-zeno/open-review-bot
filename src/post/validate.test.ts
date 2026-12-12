import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Manifest, ManifestLane, Review, ReviewFinding, ReviewLane } from "../lib/types.ts";
import { validateReviewCandidate, validateRun } from "./validate.ts";

const HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BASE = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const temps: string[] = [];

afterEach(async () => {
  await Promise.all(temps.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "flux-review-"));
  temps.push(d);
  return d;
}

function runLane(id: string): ManifestLane {
  return {
    id,
    lane: id.split("#")[0]!,
    status: "run",
    agent: "lane-trusted",
    model: "anthropic/claude-sonnet-4-5",
    thinking: "low",
    task_agent: "lane-trusted--anthropic--claude-sonnet-4-5--low",
    task: "prompts/x.md",
    packet: "packets/x.md",
    output_schema: "schemas/findings.schema.json",
    redacted: false,
    matched_files: ["src/a.ts"],
  };
}

function skippedLane(id: string, reason = "no files"): ManifestLane {
  return { id, lane: id.split("#")[0]!, status: "skipped", skip_reason: reason };
}

function manifest(over: Partial<Manifest> = {}): Manifest {
  return {
    schema_version: 1,
    job_id: "saas-1-aaaaaaaaaaaa",
    repo: "acme/example-service",
    pr: 1,
    head_sha: HEAD,
    base_sha: BASE,
    base_ref: "develop",
    created_at: "2026-10-19T00:00:00.000Z",
    max_inline: 15,
    lanes: [runLane("correctness"), skippedLane("docs")],
    ...over,
  };
}

function finding(over: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    priority: "P1",
    category: "correctness",
    file: "src/a.ts",
    line: 2,
    title: "Off-by-one in slice",
    body: "The end index is exclusive but the call treats it as inclusive.",
    fix: "Subtract one from the end index.",
    evidence: "return items.slice(0, n);",
    agent_prompt: "In src/a.ts around line 2, fix the slice end index.",
    lanes: ["correctness"],
    ...over,
  };
}

function reviewLane(id: string, status: ReviewLane["status"], extra: Partial<ReviewLane> = {}): ReviewLane {
  return { id, status, raw_findings: status === "completed" ? 1 : 0, ...extra };
}

function review(over: Partial<Review> = {}): Review {
  return {
    schema_version: 1,
    job_id: "saas-1-aaaaaaaaaaaa",
    head_sha: HEAD,
    walkthrough: ["Touches src/a.ts."],
    lanes: [reviewLane("correctness", "completed"), reviewLane("docs", "skipped", { reason: "no files" })],
    findings: [finding()],
    dropped: [],
    ...over,
  };
}

async function writeRun(
  dir: string,
  opts: { manifest?: Manifest; review?: Review; files?: Record<string, string>; skipTree?: boolean } = {},
): Promise<string> {
  const run = join(dir, "run");
  await mkdir(join(run, "tree", "src"), { recursive: true });
  await Bun.write(join(run, "manifest.json"), JSON.stringify(opts.manifest ?? manifest(), null, 2));
  await Bun.write(join(run, "review.json"), JSON.stringify(opts.review ?? review(), null, 2));
  if (!opts.skipTree) {
    const files = opts.files ?? { "src/a.ts": "export function take(n: number, items: number[]) {\n  return items.slice(0, n);\n}\n" };
    for (const [rel, body] of Object.entries(files)) {
      const path = join(run, "tree", rel);
      await mkdir(join(path, ".."), { recursive: true });
      await Bun.write(path, body);
    }
  }
  return run;
}

describe("validateRun", () => {
  test("accepts a matching review and writes validation.json", async () => {
    const run = await writeRun(await tmp());
    const result = await validateRun(run);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.review?.job_id).toBe("saas-1-aaaaaaaaaaaa");
    const report = await Bun.file(join(run, "validation.json")).json();
    expect(report).toEqual({ ok: true, errors: [] });
  });

  test("matches evidence after whitespace normalization", async () => {
    const run = await writeRun(await tmp(), {
      review: review({ findings: [finding({ evidence: "return    items.slice(0, n);" })] }),
    });
    expect((await validateRun(run)).ok).toBe(true);
  });

  test("missing lane", async () => {
    const run = await writeRun(await tmp(), {
      review: review({ lanes: [reviewLane("correctness", "completed")] }),
    });
    const result = await validateRun(run);
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes("missing lane 'docs'"))).toBe(true);
  });

  test("extra lane", async () => {
    const run = await writeRun(await tmp(), {
      review: review({
        lanes: [
          reviewLane("correctness", "completed"),
          reviewLane("docs", "skipped", { reason: "no files" }),
          reviewLane("hygiene", "completed"),
        ],
      }),
    });
    const result = await validateRun(run);
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes("extra lane 'hygiene'"))).toBe(true);
  });

  test("wrong status for skipped", async () => {
    const run = await writeRun(await tmp(), {
      review: review({
        lanes: [reviewLane("correctness", "completed"), reviewLane("docs", "completed")],
      }),
    });
    const result = await validateRun(run);
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes("lane 'docs': expected skipped, got completed"))).toBe(true);
  });

  test("run lane reported skipped is invalid", async () => {
    const run = await writeRun(await tmp(), {
      review: review({
        lanes: [reviewLane("correctness", "skipped", { reason: "nope" }), reviewLane("docs", "skipped", { reason: "no files" })],
        findings: [],
      }),
    });
    const result = await validateRun(run);
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes("lane 'correctness': expected completed or failed"))).toBe(true);
  });

  test("empty evidence is rejected even if the file exists", async () => {
    const run = await writeRun(await tmp(), {
      review: review({ findings: [finding({ evidence: "   " })] }),
    });
    const result = await validateRun(run);
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes("evidence not found"))).toBe(true);
  });

  test("job_id mismatch fails the run", async () => {
    const run = await writeRun(await tmp(), {
      review: review({ job_id: "other-1-bbbbbbbbbbbb" }),
    });
    const result = await validateRun(run);
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes("job_id mismatch"))).toBe(true);
  });

  test("duplicate review lane ids fail", async () => {
    const run = await writeRun(await tmp(), {
      review: review({
        lanes: [reviewLane("correctness", "completed"), reviewLane("correctness", "failed"), reviewLane("docs", "skipped", { reason: "no files" })],
      }),
    });
    const result = await validateRun(run);
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  test("evidence not found", async () => {
    const run = await writeRun(await tmp(), {
      review: review({ findings: [finding({ evidence: "this string is not in the file" })] }),
    });
    const result = await validateRun(run);
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes("evidence not found"))).toBe(true);
  });

  test("path escape via ../", async () => {
    const root = await tmp();
    const run = await writeRun(root);
    const secret = join(root, "secret.txt");
    await writeFile(secret, "return items.slice(0, n);");
    const escaped = review({
      findings: [finding({ file: "../secret.txt", evidence: "return items.slice(0, n);" })],
    });
    await Bun.write(join(run, "review.json"), JSON.stringify(escaped, null, 2));
    const result = await validateRun(run);
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes("path escapes tree/"))).toBe(true);
  });

  test("path escape via symlink", async () => {
    const root = await tmp();
    const run = await writeRun(root);
    const outside = join(root, "outside.ts");
    await writeFile(outside, "return items.slice(0, n);\n");
    await symlink(outside, join(run, "tree", "sneak.ts"));
    const sneaky = review({
      findings: [finding({ file: "sneak.ts", evidence: "return items.slice(0, n);" })],
    });
    await Bun.write(join(run, "review.json"), JSON.stringify(sneaky, null, 2));
    const result = await validateRun(run);
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes("path escapes tree/"))).toBe(true);
  });

  test("head_sha mismatch", async () => {
    const run = await writeRun(await tmp(), {
      review: review({ head_sha: "cccccccccccccccccccccccccccccccccccccccc" }),
    });
    const result = await validateRun(run);
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes("head_sha mismatch"))).toBe(true);
  });

  test("finding lane not in manifest", async () => {
    const run = await writeRun(await tmp(), {
      review: review({ findings: [finding({ lanes: ["correctness", "nope"] })] }),
    });
    const result = await validateRun(run);
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes("lane 'nope' is not in the manifest"))).toBe(true);
  });

  test("dropped entry naming a lane outside the manifest fails the run", async () => {
    const run = await writeRun(await tmp(), {
      review: review({ dropped: [{ lane: "ghost", file: "src/a.ts", line: 3, title: "t", reason: "not reproducible" }] }),
    });
    const result = await validateRun(run);
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes('lane "ghost" is not a manifest lane'))).toBe(true);
  });

  test("dropped entry for a manifest lane is allowed", async () => {
    const run = await writeRun(await tmp(), {
      review: review({ dropped: [{ lane: "correctness", file: "src/a.ts", line: 3, title: "t", reason: "not reproducible" }] }),
    });
    expect((await validateRun(run)).ok).toBe(true);
  });

  test("missing tree directory fails findings", async () => {
    const dir = await tmp();
    const run = join(dir, "run");
    await mkdir(run, { recursive: true });
    await Bun.write(join(run, "manifest.json"), JSON.stringify(manifest(), null, 2));
    await Bun.write(join(run, "review.json"), JSON.stringify(review(), null, 2));
    const result = await validateRun(run);
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes("tree/") || e.includes("does not exist") || e.includes("file not found"))).toBe(true);
  });

  test("finding file missing under tree fails", async () => {
    const run = await writeRun(await tmp(), { skipTree: true });
    const result = await validateRun(run);
    expect(result.ok).toBe(false);
    expect(result.errors.some(e => e.includes("file not found") || e.includes("tree/"))).toBe(true);
  });

  test("validateReviewCandidate does not write validation.json", async () => {
    const run = await writeRun(await tmp());
    await rm(join(run, "review.json"));
    const result = await validateReviewCandidate(run, review());
    expect(result.ok).toBe(true);
    expect(await Bun.file(join(run, "validation.json")).exists()).toBe(false);
  });

  test("a walkthrough with system lines beyond five model bullets still validates", async () => {
    const run = await writeRun(await tmp());
    const walkthrough = [`Coverage: local lanes skipped for 72 hunks already reviewed (${"PR reviews #1, ".repeat(30)})`, "a", "b", "c", "d", "e"];
    const result = await validateReviewCandidate(run, review({ walkthrough }));
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });
});
