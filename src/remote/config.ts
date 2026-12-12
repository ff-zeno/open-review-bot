// Client settings for the remote commands: the review URL and the person's token, read from one
// git-ignored JSON file in the open-review-bot checkout. install.sh creates it.

import { existsSync } from "node:fs";
import { join } from "node:path";

export const CLIENT_CONFIG_FILE = "open-review-bot.local.json";
/** Name used before the rename; read when the new file is absent so existing installs keep working. */
export const LEGACY_CLIENT_CONFIG_FILE = "flux-review.local.json";

/**
 * The checkout's own config file. `OPEN_REVIEW_BOT_CONFIG` (or the legacy `FLUX_REVIEW_CONFIG`) points elsewhere
 * (tests, a second identity).
 */
export function clientConfigPath(env: Record<string, string | undefined>): string {
  const override = env.OPEN_REVIEW_BOT_CONFIG || env.FLUX_REVIEW_CONFIG;
  if (override) return override;
  const root = join(import.meta.dir, "..", "..");
  const current = join(root, CLIENT_CONFIG_FILE);
  const legacy = join(root, LEGACY_CLIENT_CONFIG_FILE);
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

export type ClientConfig = { url: string; token: string };

/** Read and shape-check the file; a missing or malformed url fails the caller's URL checks. */
export async function loadClientConfig(path: string): Promise<ClientConfig | { error: string }> {
  const file = Bun.file(path);
  if (!(await file.exists())) return { error: `no client config at ${path}; run install.sh in the open-review-bot checkout` };
  let c: Partial<Record<keyof ClientConfig, unknown>> | null;
  try { c = JSON.parse(await file.text()); } catch { return { error: `${path} is not valid JSON` }; }
  if (typeof c?.token !== "string" || !c.token) return { error: `${path} has no "token"` };
  return { url: String(c.url ?? ""), token: c.token };
}
