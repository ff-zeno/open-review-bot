import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { validateManifest, validateReview } from "../lib/schema.ts";
import { normWs } from "../lib/text.ts";
import type { Manifest, Review, ReviewFinding } from "../lib/types.ts";

export type ValidateRunResult = {
  ok: boolean;
  errors: string[];
  review?: Review;
  manifest?: Manifest;
};

function contained(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

async function resolveInsideTree(
  treeDir: string,
  file: string,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  let treeReal: string;
  try {
    treeReal = await realpath(treeDir);
  } catch {
    return { ok: false, error: "tree/ does not exist" };
  }
  const candidate = join(treeDir, file);
  if (!contained(treeDir, candidate)) {
    return { ok: false, error: `path escapes tree/: ${file}` };
  }
  let fileReal: string;
  try {
    fileReal = await realpath(candidate);
  } catch {
    return { ok: false, error: `file not found: ${file}` };
  }
  if (!contained(treeReal, fileReal)) {
    return { ok: false, error: `path escapes tree/: ${file}` };
  }
  return { ok: true, path: fileReal };
}

async function checkFinding(
  treeDir: string,
  manifestIds: Set<string>,
  f: ReviewFinding,
  errors: string[],
): Promise<void> {
  const label = f.title;
  for (const id of f.lanes) {
    if (!manifestIds.has(id)) errors.push(`finding '${label}': lane '${id}' is not in the manifest`);
  }
  const resolved = await resolveInsideTree(treeDir, f.file);
  if (!resolved.ok) {
    errors.push(`finding '${label}': ${resolved.error}`);
    return;
  }
  const text = await Bun.file(resolved.path).text();
  if (!normWs(text).includes(normWs(f.evidence)) || normWs(f.evidence) === "") {
    errors.push(`finding '${label}': evidence not found in ${f.file}`);
  }
}

function checkLanes(manifest: Manifest, review: Review, errors: string[]): void {
  const manifestIds = manifest.lanes.map(l => l.id);
  const reviewIds = review.lanes.map(l => l.id);
  const mSet = new Set(manifestIds);
  const rSet = new Set(reviewIds);
  for (const id of mSet) {
    if (!rSet.has(id)) errors.push(`missing lane '${id}'`);
  }
  for (const id of rSet) {
    if (!mSet.has(id)) errors.push(`extra lane '${id}'`);
  }
  if (reviewIds.length !== rSet.size) errors.push("duplicate lane ids in review");
  const reviewById = new Map(review.lanes.map(l => [l.id, l]));
  for (const ml of manifest.lanes) {
    const rl = reviewById.get(ml.id);
    if (!rl) continue;
    if (ml.status === "skipped" && rl.status !== "skipped") {
      errors.push(`lane '${ml.id}': expected skipped, got ${rl.status}`);
    }
    if (ml.status === "run" && rl.status !== "completed" && rl.status !== "failed") {
      errors.push(`lane '${ml.id}': expected completed or failed, got ${rl.status}`);
    }
  }
}

export async function validateReviewCandidate(runDir: string, reviewRaw: unknown): Promise<ValidateRunResult> {
  const errors: string[] = [];
  let review: Review | undefined;
  let manifest: Manifest | undefined;

  let manifestRaw: unknown;
  try {
    manifestRaw = await Bun.file(join(runDir, "manifest.json")).json();
  } catch (e) {
    errors.push(`manifest.json: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (reviewRaw !== undefined) {
    const checked = await validateReview(reviewRaw);
    if (checked.ok) review = checked.value;
    else for (const err of checked.errors) errors.push(`review${err}`);
  }
  if (manifestRaw !== undefined) {
    const checked = await validateManifest(manifestRaw);
    if (checked.ok) manifest = checked.value;
    else for (const err of checked.errors) errors.push(`manifest${err}`);
  }

  if (review && manifest) {
    if (review.job_id !== manifest.job_id) {
      errors.push(`job_id mismatch: review=${review.job_id} manifest=${manifest.job_id}`);
    }
    if (review.head_sha !== manifest.head_sha) {
      errors.push(`head_sha mismatch: review=${review.head_sha} manifest=${manifest.head_sha}`);
    }
    checkLanes(manifest, review, errors);
    const manifestIds = new Set(manifest.lanes.map(l => l.id));
    const treeDir = join(runDir, "tree");
    for (const f of review.findings) {
      await checkFinding(treeDir, manifestIds, f, errors);
    }
    for (const [i, d] of review.dropped.entries()) {
      if (!manifestIds.has(d.lane)) errors.push(`dropped[${i}] (${d.title}): lane "${d.lane}" is not a manifest lane`);
    }
  }

  const result: ValidateRunResult = { ok: errors.length === 0, errors };
  if (review) result.review = review;
  if (manifest) result.manifest = manifest;
  return result;
}

export async function validateRun(runDir: string): Promise<ValidateRunResult> {
  const errors: string[] = [];
  let reviewRaw: unknown = undefined;
  try {
    reviewRaw = await Bun.file(join(runDir, "review.json")).json();
  } catch (e) {
    errors.push(`review.json: ${e instanceof Error ? e.message : String(e)}`);
  }

  const candidate = await validateReviewCandidate(runDir, reviewRaw);
  errors.push(...candidate.errors);

  const result: ValidateRunResult = { ok: errors.length === 0, errors };
  if (candidate.review) result.review = candidate.review;
  if (candidate.manifest) result.manifest = candidate.manifest;
  await Bun.write(join(runDir, "validation.json"), `${JSON.stringify({ ok: result.ok, errors: result.errors }, null, 2)}\n`);
  return result;
}
