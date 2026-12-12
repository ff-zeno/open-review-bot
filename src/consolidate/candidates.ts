import { createHash } from "node:crypto";
import type { Candidate, LaneResult } from "../lib/types.ts";

/** First 12 hex of sha1(`${source}\0${origin}\0${file}\0${line ?? ""}\0${title}`). */
export function candidateId(
  source: Candidate["source"],
  origin: string,
  file: string,
  line: number | null,
  title: string,
): string {
  return createHash("sha1")
    .update(`${source}\0${origin}\0${file}\0${line ?? ""}\0${title}`)
    .digest("hex")
    .slice(0, 12);
}

export function fromLaneResult(r: LaneResult, laneId: string): Candidate[] {
  return r.findings.map(f => {
    let file = f.file;
    while (file.startsWith("./")) file = file.slice(2);
    if (file.startsWith("tree/")) file = file.slice(5);
    return {
      ...f,
      file,
      id: candidateId("lane", r.model, file, f.line, f.title),
      source: "lane" as const,
      lane: laneId,
      origin: r.model,
    };
  });
}
