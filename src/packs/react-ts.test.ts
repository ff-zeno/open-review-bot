import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { reactClusterKey, reactTsPack } from "./react-ts.ts";

describe("reactClusterKey", () => {
  test("clusters under src/<area>/<feature>", () => {
    expect(reactClusterKey("src/features/login/hooks.ts")).toBe("src/features/login");
    expect(reactClusterKey("src/uikit/Button.tsx")).toBe("src/uikit");
    expect(reactClusterKey("src/index.ts")).toBe("src");
    expect(reactClusterKey("vite.config.ts")).toBe(".");
  });
});

describe("react-ts relatedContext", () => {
  test("follows relative imports on a tiny fixture", async () => {
    const tree = await mkdtemp(join(tmpdir(), "flux-react-rel-"));
    await mkdir(join(tree, "src/features/foo"), { recursive: true });
    await Bun.write(join(tree, "src/features/foo/a.ts"), `import { b } from "./b";\nexport const a = b;\n`);
    await Bun.write(join(tree, "src/features/foo/b.ts"), `export const b = 1;\n`);
    const map = await reactTsPack.relatedContext(tree, [{ path: "src/features/foo/a.ts", lines: [[1, 2]] }], {
      maxBytesPerFile: 16_000,
    });
    const related = map["src/features/foo/a.ts"];
    expect(related).toBeDefined();
    const files = related!.flatMap(r => r.snippets.map(s => s.loc.file));
    expect(files).toContain("src/features/foo/b.ts");
  });
});
