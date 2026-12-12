import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { PackName, RepoConfig } from "../lib/types.ts";
import { goPack } from "./go.ts";
import { reactTsPack } from "./react-ts.ts";
import type { LaneMetadata, StackPack } from "./types.ts";

const PACKS: Record<PackName, StackPack> = {
  go: goPack,
  "react-ts": reactTsPack,
};

export function isPackName(raw: unknown): raw is PackName {
  return raw === "go" || raw === "react-ts";
}

export function getPack(name: string): StackPack {
  if (!isPackName(name)) throw new Error(`unknown pack: ${name}`);
  return PACKS[name];
}

/** `<repo-name>` is the part after the owner. */
export function profileSlug(repo: string): string {
  const slash = repo.lastIndexOf("/");
  return slash >= 0 ? repo.slice(slash + 1) : repo;
}

/** Profile file if present, else pack file. Full replace (route-rules). Throws when the pack file is missing. */
export function resolvePackFile(root: string, repo: Pick<RepoConfig, "name" | "pack">, rel: string): string {
  const profile = join(root, "profiles", profileSlug(repo.name), rel);
  if (existsSync(profile)) return profile;
  const pack = join(root, "packs", repo.pack, rel);
  if (!existsSync(pack)) throw new Error(`missing pack file: ${pack}`);
  return pack;
}

/** Read lane summaries from pack prompts, honoring profile replacements for metadata. */
export async function loadLaneMetadata(root: string, repo: Pick<RepoConfig, "name" | "pack">): Promise<LaneMetadata[]> {
  const lanes = getPack(repo.pack).defaultLanes;
  return Promise.all(lanes.map(async lane => {
    const packPath = join(root, "packs", repo.pack, "lanes", `${lane}.md`);
    const overlayPath = join(root, "profiles", profileSlug(repo.name), "lanes", `${lane}.md`);
    const packText = await Bun.file(packPath).text();
    const overlayText = existsSync(overlayPath) ? await Bun.file(overlayPath).text() : "";
    const field = (key: "checks" | "relevant_when"): string => {
      const pattern = new RegExp(`^${key}:\\s*(.+)$`, "m");
      const value = overlayText.match(pattern)?.[1]?.trim() ?? packText.match(pattern)?.[1]?.trim();
      if (!value) throw new Error(`missing ${key} metadata: ${packPath}`);
      return value;
    };
    return { lane, checks: field("checks"), relevant_when: field("relevant_when") };
  }));
}

export async function readNotes(root: string, repoName: string): Promise<string | null> {
  const p = join(root, "profiles", profileSlug(repoName), "notes.md");
  if (!existsSync(p)) return null;
  const text = await Bun.file(p).text();
  return text.length > 0 ? text : null;
}

/** Same join as the old `prompts/lanes` + `targets/.../lanes` overlay: raw file texts, `\n\n` between, one trailing newline. */
function joinPromptParts(parts: string[]): string {
  return parts.join("\n\n").replace(/\n*$/, "\n");
}

async function renderPromptParts(
  root: string,
  repo: Pick<RepoConfig, "name" | "pack">,
  kind: "lanes" | "finder",
  lane: string,
): Promise<string> {
  const pack = join(root, "packs", repo.pack, kind, `${lane}.md`);
  if (!existsSync(pack)) throw new Error(`missing pack file: ${pack}`);
  const parts = [await Bun.file(pack).text()];
  const overlay = join(root, "profiles", profileSlug(repo.name), kind, `${lane}.md`);
  if (existsSync(overlay)) parts.push(await Bun.file(overlay).text());
  const notes = await readNotes(root, repo.name);
  if (notes != null) parts.push(notes);
  return joinPromptParts(parts);
}

export async function renderLanePromptBody(
  root: string,
  repo: Pick<RepoConfig, "name" | "pack">,
  lane: string,
): Promise<string> {
  return renderPromptParts(root, repo, "lanes", lane);
}

export async function renderFinderPrompt(
  root: string,
  repo: Pick<RepoConfig, "name" | "pack">,
  lane: string,
): Promise<string> {
  const preamblePath = join(root, "packs/_shared/finder-preamble.md");
  const parts = existsSync(preamblePath) ? [await Bun.file(preamblePath).text()] : [];
  parts.push(await renderPromptParts(root, repo, "finder", lane));
  return joinPromptParts(parts);
}

export async function materializeFinderPrompts(
  root: string,
  dest: string,
  repo: Pick<RepoConfig, "name" | "pack">,
  lanes: readonly string[],
): Promise<void> {
  await mkdir(dest, { recursive: true });
  for (const lane of lanes) {
    await Bun.write(join(dest, `${lane}.md`), await renderFinderPrompt(root, repo, lane));
  }
}

export { goPack } from "./go.ts";
export { reactTsPack } from "./react-ts.ts";
export { PACK_NAMES } from "./types.ts";
export type { LaneMetadata, StackPack, StaticCheckOpts, StaticCheckResult } from "./types.ts";
