import { createHash } from "node:crypto";

/** First 12 hex chars of sha256("<file>|<bucket>|<norm title>"). */
export function fingerprint(file: string, line: number | null, title: string): string {
  const bucket = line == null ? "-" : String(Math.floor((line - 1) / 7));
  const norm = title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return createHash("sha256").update(`${file}|${bucket}|${norm}`).digest("hex").slice(0, 12);
}
