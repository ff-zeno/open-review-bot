/** Glob match for repo-relative paths. `*` is one path segment; `**` is any depth. */

function globToRegExp(pattern: string): RegExp {
  let i = 0;
  let out = "^";
  const s = pattern;
  while (i < s.length) {
    if (s.startsWith("**/", i)) {
      out += "(?:.*/)?";
      i += 3;
      continue;
    }
    if (s[i] === "*" && s[i + 1] === "*") {
      out += ".*";
      i += 2;
      continue;
    }
    if (s[i] === "*") {
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (s[i] === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    const ch = s[i]!;
    if (/[.*+?^${}()|[\]\\]/.test(ch)) out += `\\${ch}`;
    else out += ch;
    i += 1;
  }
  out += "$";
  return new RegExp(out);
}

export function normalizeRepoPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function matchGlob(path: string, pattern: string): boolean {
  const p = normalizeRepoPath(path);
  const g = pattern.replaceAll("\\", "/");
  if (globToRegExp(g).test(p)) return true;
  if (!g.includes("/")) return globToRegExp(`**/${g}`).test(p);
  return false;
}

export function matchesAny(path: string, patterns: readonly string[]): boolean {
  for (const g of patterns) {
    if (matchGlob(path, g)) return true;
  }
  return false;
}
