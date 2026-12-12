/** Configurable @handle matching for conversation and review-comment triggers. */

export type MentionKind = "review" | "full" | "force";

export function mentionHandles(handle: string, botLogin?: string | null): string[] {
  const base = handle.trim().replace(/^@/, "");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const h of [base, botLogin?.trim().replace(/^@/, "") ?? ""]) {
    if (!h) continue;
    const k = h.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(h);
  }
  return out;
}

/**
 * `@<handle> review` is incremental; `@<handle> full review` is a fresh full review.
 * Handle matching is case-insensitive. `full review` wins if both appear.
 */
export function parseMention(body: string, handles: string[]): MentionKind | null {
  if (!body || handles.length === 0) return null;
  const escaped = handles.map(h => h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const re = new RegExp(`@(?:${escaped})(?![A-Za-z0-9])(\\s+full)?\\s+review\\b(\\s+--force\\b)?`, "gi");
  let full = false;
  let review = false;
  for (const m of body.matchAll(re)) {
    if (m[1] && m[2]) return "force";
    if (m[1]) full = true;
    else review = true;
  }
  if (full) return "full";
  if (review) return "review";
  return null;
}

/**
 * Any human who can comment on a configured repository may start a review. `author_association` is not consulted:
 * the App token can report an organization member as CONTRIBUTOR. Only bots and the App's own login are excluded.
 */
export function isTriggerAuthor(opts: { user: string; user_type: string; botLogin?: string | null }): boolean {
  if (opts.user_type.toLowerCase() === "bot") return false;
  if (/\[bot\]$/i.test(opts.user)) return false;
  if (opts.botLogin && opts.user.toLowerCase() === opts.botLogin.toLowerCase()) return false;
  return true;
}
