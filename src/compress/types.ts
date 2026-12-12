export type FileStatus = "added" | "modified" | "deleted" | "renamed";

export type DropReason = "generated" | "rename-only" | "budget" | "lockfile" | "binary";

export interface CompressedFile {
  path: string;
  status: FileStatus;
  risk: number;
  tokens: number;
  patch: string;
}

export interface DroppedFile {
  path: string;
  reason: DropReason;
  /** Head-side inclusive range when a hunk was trimmed for budget. */
  hunk?: [start: number, end: number];
}

export interface CompressedDiff {
  files: CompressedFile[];
  dropped: DroppedFile[];
  total_tokens: number;
}

export interface RiskGlob {
  glob: string;
  risk: number;
}

export interface CompressOpts {
  tokenBudget: number;
  riskGlobs?: RiskGlob[];
  /** Max fraction of tokenBudget any one file may occupy. Default 0.15. */
  perFileCap?: number;
  /** Head checkout; expandable hunks (Go funcs) expand to that enclosing body. */
  headTree?: string;
  generatedGlobs?: readonly string[];
  expandPath?: (path: string) => boolean;
}
