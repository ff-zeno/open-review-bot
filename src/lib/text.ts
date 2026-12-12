/** Collapse runs of whitespace to one space and trim. */
export function normWs(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}
