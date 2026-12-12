import { expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relmapCommand } from "./command.ts";

test("relmap distinguishes usage errors, help, and unreadable patches", async () => {
  for (const args of [[], ["unexpected"], ["--tree"], ["--tree", "--diff"], ["--tree=x", "--diff=y"], ["--diff=y", "--out=z"], ["--tree=x", "--out=z"], ["--tree=x", "--diff=y", "--out=z", "--max-bytes-per-file=-1"], ["--tree=x", "--diff=y", "--out=z", "--max-bytes-per-file=1.5"], ["--tree=x", "--diff=y", "--out=z", "--max-bytes-per-file=NaN"]]) {
    expect(await relmapCommand(args)).toBe(2);
  }
  expect(await relmapCommand(["--help"])).toBe(0);
  expect(await relmapCommand(["-h"])).toBe(0);
  expect(await relmapCommand(["--tree=.", "--diff=/nonexistent/flux-mutation.patch", "--out=/nonexistent/out.json", "--max-bytes-per-file=0"])).toBe(1);
});

const dir = mkdtempSync(join(tmpdir(), "relmap-cmd-"));
const nonGo = join(dir, "readme.patch");
await Bun.write(nonGo, ["diff --git a/README.md b/README.md", "--- a/README.md", "+++ b/README.md", "@@ -1 +1 @@", "-a", "+b", ""].join("\n"));

test("space-separated flags write the map and report counts", async () => {
  const out = join(dir, "space.json");
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await relmapCommand(["--tree", dir, "--diff", nonGo, "--out", out])).toBe(0);
    expect(log.mock.calls[0]![0]).toMatch(/^relmap: 1 files 0 symbols \d+ bytes \d+ms$/);
  } finally {
    log.mockRestore();
  }
  expect(await Bun.file(out).json()).toEqual({ "README.md": [] });
});

test("a flag followed by another flag is a missing value, not a value", async () => {
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await relmapCommand(["--tree", "--x", "--diff", nonGo, "--out", join(dir, "swallow.json")])).toBe(2);
  } finally {
    err.mockRestore();
  }
});

test("running the module as a script uses argv and sets the exit code", () => {
  const out = join(dir, "script.json");
  const ok = Bun.spawnSync(["bun", join(import.meta.dir, "command.ts"), "--tree", dir, "--diff", nonGo, "--out", out]);
  expect(ok.exitCode).toBe(0);
  expect(Bun.spawnSync(["bun", join(import.meta.dir, "command.ts"), "--bogus"]).exitCode).toBe(2);
});
