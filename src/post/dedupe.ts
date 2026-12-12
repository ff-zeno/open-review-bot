import type { Category, ReviewFinding } from "../lib/types.ts";
import { CATEGORY_HEADER } from "./render.ts";

/** Fallback author login when the GitHub App slug is unknown; comments are also recognized by their marker. */
export const OUR_BOT_LOGIN = "open-review-bot[bot]";

const OUR_MARKERS = ["**open-review-bot**", "**flux-review**", "<!-- open-review-bot:", "<!-- flux-review:"];

export type PostedComment = {
  user: string;
  path: string | null;
  line: number | null;
  start_line: number | null;
  body: string;
};

const CATEGORIES = Object.keys(CATEGORY_HEADER) as Category[];

export function normTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function titleTokens(title: string): Set<string> {
  return new Set(normTitle(title).split(" ").filter(Boolean));
}

/** Exact normalized match, containment of a long phrase, or high token Jaccard. */
export function titlesSimilar(a: string, b: string): boolean {
  const na = normTitle(a);
  const nb = normTitle(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length >= 12 && nb.length >= 12 && (na.includes(nb) || nb.includes(na))) return true;
  const ta = titleTokens(na);
  const tb = titleTokens(nb);
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const union = ta.size + tb.size - inter;
  return union > 0 && inter / union >= 0.7;
}

export function isOurComment(c: PostedComment, botLogin: string = OUR_BOT_LOGIN): boolean {
  if (c.user.toLowerCase() === botLogin.toLowerCase()) return true;
  return OUR_MARKERS.some(marker => c.body.includes(marker));
}

function commentCategory(body: string): Category | null {
  for (const cat of CATEGORIES) {
    if (body.includes(CATEGORY_HEADER[cat])) return cat;
  }
  const lower = body.toLowerCase();
  for (const cat of CATEGORIES) {
    if (lower.includes(cat)) return cat;
  }
  return null;
}

function commentTitle(body: string): string {
  const m = body.match(/\*\*([^*]+)\*\*/);
  if (m?.[1] && !m[1].includes("open-review-bot") && !m[1].includes("flux-review") && !m[1].includes("Problem") && !m[1].includes("Fix")) {
    return m[1].trim();
  }
  return body;
}

function lineWindow(start: number, end: number): [number, number] {
  return start <= end ? [start, end] : [end, start];
}

function findingWindow(line: number): [number, number] {
  const lo = Math.floor((line - 1) / 7) * 7 + 1;
  return [lo, lo + 6];
}

function windowsOverlap(a: [number, number], b: [number, number]): boolean {
  return a[0] <= b[1] && b[0] <= a[1];
}

function commentWindow(c: PostedComment): [number, number] | null {
  if (c.line == null && c.start_line == null) return null;
  const end = c.line ?? c.start_line!;
  const start = c.start_line ?? c.line!;
  return lineWindow(start, end);
}

function fileAndLineMatch(f: ReviewFinding, c: PostedComment): boolean {
  if (!c.path || c.path !== f.file) return false;
  if (f.line == null) return false;
  const cw = commentWindow(c);
  if (!cw) return false;
  return windowsOverlap(findingWindow(f.line), cw);
}

function matchesPosted(f: ReviewFinding, c: PostedComment): boolean {
  const cat = commentCategory(c.body);
  if (fileAndLineMatch(f, c) && (cat == null || cat === f.category)) return true;
  const postedTitle = commentTitle(c.body);
  if (!titlesSimilar(f.title, postedTitle)) return false;
  return !c.path || c.path === f.file;
}

/** Drop findings that match an already-posted comment from our app (`botLogin` is the App's `{slug}[bot]` login). */
export function dropPostedDuplicates(findings: ReviewFinding[], comments: PostedComment[], botLogin?: string): ReviewFinding[] {
  const ours = comments.filter(c => isOurComment(c, botLogin));
  if (ours.length === 0) return findings;
  return findings.filter(f => !ours.some(c => matchesPosted(f, c)));
}
