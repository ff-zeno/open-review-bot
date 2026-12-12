import { describe, expect, test } from "bun:test";
import { assertInsideWorkDir } from "./index.ts";

describe("assertInsideWorkDir", () => {
  test("allows paths strictly inside work_dir", () => {
    expect(() => assertInsideWorkDir("/tmp/work", "/tmp/work/runs/job")).not.toThrow();
  });

  test("refuses work_dir itself, siblings, and prefix attacks", () => {
    expect(() => assertInsideWorkDir("/tmp/work", "/tmp/work")).toThrow(/work_dir itself/);
    expect(() => assertInsideWorkDir("/tmp/work", "/tmp/other")).toThrow(/outside work_dir/);
    expect(() => assertInsideWorkDir("/tmp/work", "/tmp/work-evil/x")).toThrow(/outside work_dir/);
    expect(() => assertInsideWorkDir("/tmp/work", "/tmp/work2")).toThrow(/outside work_dir/);
  });
});
