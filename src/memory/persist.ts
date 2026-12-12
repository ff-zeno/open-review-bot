import { join } from "node:path";
import type { MemorySkip } from "./types.ts";

export const MEMORY_SKIPS_FILE = "memory-skips.json";

/** Persist verify-stage memory skips next to the run so assemble can load them. */
export async function writeMemorySkips(dir: string, skips: MemorySkip[]): Promise<void> {
  await Bun.write(join(dir, MEMORY_SKIPS_FILE), `${JSON.stringify(skips)}\n`);
}

export async function loadMemorySkips(dir: string): Promise<MemorySkip[]> {
  const file = Bun.file(join(dir, MEMORY_SKIPS_FILE));
  if (!(await file.exists())) return [];
  const raw: unknown = await file.json();
  return Array.isArray(raw) ? (raw as MemorySkip[]) : [];
}
