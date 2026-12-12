import Ajv, { type ErrorObject, type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";
// Static imports so `bun build` can bundle the schemas into the submit_review tool (scripts/setup-profile.sh).
import findingsSchema from "../../schemas/findings.schema.json";
import manifestSchema from "../../schemas/manifest.schema.json";
import reviewSchema from "../../schemas/review.schema.json";
import type { LaneResult, Manifest, Review } from "./types.ts";

const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);

const SCHEMAS = {
  "findings.schema.json": findingsSchema,
  "manifest.schema.json": manifestSchema,
  "review.schema.json": reviewSchema,
} as const;

const cache = new Map<keyof typeof SCHEMAS, ValidateFunction>();

function compile(name: keyof typeof SCHEMAS): ValidateFunction {
  let v = cache.get(name);
  if (!v) {
    v = ajv.compile(SCHEMAS[name]);
    cache.set(name, v);
  }
  return v;
}

export type Validation<T> = { ok: true; value: T } | { ok: false; errors: string[] };

function pointerValue(data: unknown, instancePath: string): unknown {
  if (!instancePath) return data;
  let cur: unknown = data;
  for (const raw of instancePath.split("/").slice(1)) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function formatError(e: ErrorObject, data: unknown): string {
  const path = e.instancePath || "/";
  const msg = e.message ?? "is invalid";
  const params = e.params as Record<string, unknown>;
  if (e.keyword === "maxLength" || e.keyword === "minLength") {
    const value = pointerValue(data, e.instancePath);
    if (typeof value === "string") return `${path} ${msg} (has ${value.length})`;
  }
  if (e.keyword === "enum" && Array.isArray(params.allowedValues)) {
    return `${path} ${msg}: ${params.allowedValues.map(v => JSON.stringify(v)).join(", ")}`;
  }
  if (e.keyword === "required" && typeof params.missingProperty === "string") {
    return `${path} must have required property '${params.missingProperty}'`;
  }
  if (e.keyword === "additionalProperties" && typeof params.additionalProperty === "string") {
    return `${path} ${msg} ('${params.additionalProperty}')`;
  }
  return `${path} ${msg}`;
}

async function check<T>(name: keyof typeof SCHEMAS, data: unknown): Promise<Validation<T>> {
  const v = compile(name);
  if (v(data)) return { ok: true, value: data as T };
  return { ok: false, errors: (v.errors ?? []).map(e => formatError(e, data)) };
}

export const validateManifest = (d: unknown) => check<Manifest>("manifest.schema.json", d);
export const validateReview = (d: unknown) => check<Review>("review.schema.json", d);
export const validateLaneResult = (d: unknown) => check<LaneResult>("findings.schema.json", d);
