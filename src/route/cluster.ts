import { goClusterKey } from "../packs/go.ts";
import { splitUnifiedDiff } from "../prepare/diff.ts";
import { normalizeRepoPath } from "../prepare/match.ts";
import type { ClusterDraft, RouteFile } from "./types.ts";
import { eligibilitySignature } from "./eligibility.ts";

export function clusterId(path: string, clusterKey: (path: string) => string = goClusterKey): string {
  return clusterKey(path);
}

export function countDiffLines(text: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

export function filesFromDiff(patch: string): RouteFile[] {
  const out: RouteFile[] = [];
  const seen = new Set<string>();
  for (const f of splitUnifiedDiff(patch)) {
    if (f.path.length === 0) continue;
    const path = normalizeRepoPath(f.path);
    if (seen.has(path)) continue;
    seen.add(path);
    const { added, removed } = countDiffLines(f.text);
    out.push({ path, added, removed, patch: f.text });
  }
  return out;
}

export function clusterFiles(
  files: RouteFile[],
  clusterKey: (path: string) => string = goClusterKey,
  eligibilityOf?: (path: string) => Set<string>,
): ClusterDraft[] {
  const map = new Map<string, RouteFile[]>();
  for (const f of files) {
    const path = normalizeRepoPath(f.path);
    const id = clusterKey(path);
    const row: RouteFile = { ...f, path };
    const arr = map.get(id);
    if (arr) arr.push(row);
    else map.set(id, [row]);
  }
  const drafts: ClusterDraft[] = [];
  for (const [key, group] of map) {
    const uniq: RouteFile[] = [];
    const seen = new Set<string>();
    for (const f of group) {
      if (seen.has(f.path)) continue;
      seen.add(f.path);
      uniq.push(f);
    }
    const added = uniq.reduce((s, f) => s + f.added, 0);
    const removed = uniq.reduce((s, f) => s + f.removed, 0);
    if (!eligibilityOf) {
      drafts.push({ id: key, files: uniq, added, removed });
      continue;
    }
    const bySig = new Map<string, { files: RouteFile[]; eligible: string[] }>();
    for (const f of uniq) {
      const eligible = [...eligibilityOf(f.path)].sort();
      const sig = eligibilitySignature(eligible);
      const part = bySig.get(sig);
      if (part) part.files.push(f);
      else bySig.set(sig, { files: [f], eligible });
    }
    const split = bySig.size > 1;
    for (const [sig, part] of bySig) {
      drafts.push({
        id: split ? `${key}~${sig}` : key,
        files: part.files,
        added: part.files.reduce((s, f) => s + f.added, 0),
        removed: part.files.reduce((s, f) => s + f.removed, 0),
        eligible: part.eligible,
      });
    }
  }
  drafts.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return drafts;
}
