/** A source location in the reviewed tree; `symbol` names the enclosing top-level declaration. */
export interface Loc {
  file: string;
  line: number;
  symbol?: string;
}

export interface RelatedSymbol {
  /** Changed declaration, `Recv.Method` for methods. */
  symbol: string;
  /** func | method | type | const | var */
  kind: string;
  /** Declarations that reference the changed symbol. */
  callers: Loc[];
  /** Repository declarations the changed symbol references. */
  callees: Loc[];
  /** Verbatim code for callers and callees; `loc.line` is the first line of `text`. */
  snippets: { loc: Loc; text: string }[];
}

/** Changed file path -> changed symbols; an empty list means no supported symbols were found. */
export type RelatedMap = Record<string, RelatedSymbol[]>;

export interface ChangedRanges {
  path: string;
  /** Inclusive head-side line ranges. */
  lines: [number, number][];
}

export interface RelatedOptions {
  /** Snippet byte budget per changed file (summed over its symbols). */
  maxBytesPerFile: number;
}
