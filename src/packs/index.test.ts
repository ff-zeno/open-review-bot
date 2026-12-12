import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { renderFinderPrompt, renderLanePromptBody, resolvePackFile } from "./index.ts";

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "flux-packs-"));
  await mkdir(join(root, "packs/go/lanes"), { recursive: true });
  await mkdir(join(root, "packs/go/finder"), { recursive: true });
  await Bun.write(join(root, "packs/go/lanes/correctness.md"), "pack-lane\n");
  await Bun.write(join(root, "packs/go/finder/correctness.md"), "pack-finder\n");
  await Bun.write(join(root, "packs/go/route-rules.yml"), "pack-rules\n");
  return root;
}

describe("resolvePackFile", () => {
  test("uses the pack file when no profile overlay exists", async () => {
    const root = await fixture();
    expect(resolvePackFile(root, { name: "acme/demo", pack: "go" }, "route-rules.yml")).toBe(
      join(root, "packs/go/route-rules.yml"),
    );
  });

  test("replaces route-rules with the profile file when present", async () => {
    const root = await fixture();
    await mkdir(join(root, "profiles/demo"), { recursive: true });
    await Bun.write(join(root, "profiles/demo/route-rules.yml"), "profile-rules\n");
    expect(resolvePackFile(root, { name: "acme/demo", pack: "go" }, "route-rules.yml")).toBe(
      join(root, "profiles/demo/route-rules.yml"),
    );
  });

  test("throws when the pack file is missing", async () => {
    const root = await fixture();
    expect(() => resolvePackFile(root, { name: "acme/demo", pack: "go" }, "lanes/missing.md")).toThrow(
      /missing pack file/,
    );
  });
});

describe("prompt resolution", () => {
  test("appends profile notes after the pack body", async () => {
    const root = await fixture();
    await mkdir(join(root, "profiles/demo"), { recursive: true });
    await Bun.write(join(root, "profiles/demo/notes.md"), "repo-notes\n");
    const body = await renderLanePromptBody(root, { name: "acme/demo", pack: "go" }, "correctness");
    expect(body).toBe("pack-lane\n\n\nrepo-notes\n");
  });

  test("appends profile lane/finder after the pack, then notes", async () => {
    const root = await fixture();
    await mkdir(join(root, "profiles/demo/finder"), { recursive: true });
    await Bun.write(join(root, "profiles/demo/finder/correctness.md"), "profile-finder\n");
    await Bun.write(join(root, "profiles/demo/notes.md"), "repo-notes\n");
    const body = await renderFinderPrompt(root, { name: "acme/demo", pack: "go" }, "correctness");
    expect(body).toBe("pack-finder\n\n\nprofile-finder\n\n\nrepo-notes\n");
  });

  test("prepends the shared finder preamble when present", async () => {
    const root = await fixture();
    await mkdir(join(root, "packs/_shared"), { recursive: true });
    await Bun.write(join(root, "packs/_shared/finder-preamble.md"), "live-pr-preamble\n");
    const body = await renderFinderPrompt(root, { name: "acme/demo", pack: "go" }, "correctness");
    expect(body.startsWith("live-pr-preamble\n")).toBe(true);
    expect(body).toContain("pack-finder");
  });
});

