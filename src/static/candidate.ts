export function clip(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n);
}

export function firstLines(text: string, n: number): string {
  if (text.length === 0) return "";
  return text.split("\n").slice(0, n).join("\n");
}

export function normalizeRepoPath(file: string, root?: string): string {
  let f = file.replaceAll("\\", "/");
  if (root) {
    const r = root.replaceAll("\\", "/").replace(/\/+$/, "");
    if (f === r) return "";
    if (f.startsWith(`${r}/`)) f = f.slice(r.length + 1);
  }
  if (f.startsWith("./")) f = f.slice(2);
  return f;
}
