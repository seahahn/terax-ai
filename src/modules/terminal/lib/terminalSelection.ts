// Pure, testable core for keyboard-driven viewport text selection
// (Shift+Option+Arrow word selection, Shift+Cmd+Arrow line selection).
//
// The live xterm `Terminal` is intentionally NOT referenced here. The wrapper in
// rendererPool.ts adapts the terminal buffer into the small `SelectionBuffer`
// interface below and feeds the previous `SelectionState`. Keeping the geometry
// pure lets us unit-test the word/line movement and the anchor/active bookkeeping
// without a DOM-backed terminal.

export type SelectDir = "left" | "right";
export type SelectUnit = "word" | "line";

export interface SelPoint {
  /** 0-based column. */
  col: number;
  /** 0-based absolute buffer row. */
  row: number;
}

/** The two endpoints of an in-progress keyboard selection. `anchor` stays put; `active` moves. */
export interface SelectionState {
  anchor: SelPoint;
  active: SelPoint;
}

/** Arguments for `term.select(column, row, length)`. */
export interface SelectionRange {
  startCol: number;
  startRow: number;
  length: number;
}

/** The slice of the xterm buffer the algorithm needs, decoupled from the live Terminal. */
export interface SelectionBuffer {
  /** Terminal width in columns. */
  cols: number;
  /** Untrimmed row text — equivalent to `getLine(row).translateToString(false)`. */
  lineText(row: number): string;
  /** Trimmed content length of a row — equivalent to `getLine(row).translateToString(true).length`. */
  contentLen(row: number): number;
  /** Last addressable content row (the cursor's absolute row). Used to bound row crossing. */
  lastRow: number;
}

// Matches readline M-b: from `col`, skip any spaces to the left, then skip the
// preceding run of non-spaces. Lands on the start of the word to the left.
export function wordBoundaryLeft(line: string, col: number): number {
  let i = Math.min(col, line.length);
  while (i > 0 && line[i - 1] === " ") i--;
  while (i > 0 && line[i - 1] !== " ") i--;
  return i;
}

// Matches readline M-f: from `col`, skip the run of non-spaces to the right,
// then skip the following spaces. Lands on the start of the next word.
export function wordBoundaryRight(line: string, col: number): number {
  const len = line.length;
  let i = Math.max(col, 0);
  while (i < len && line[i] !== " ") i++;
  while (i < len && line[i] === " ") i++;
  return i;
}

/** Returns the two points ordered start-before-end for `term.select`. */
export function orderPoints(a: SelPoint, b: SelPoint): [SelPoint, SelPoint] {
  const aBeforeB = a.row < b.row || (a.row === b.row && a.col <= b.col);
  return aBeforeB ? [a, b] : [b, a];
}

const samePoint = (a: SelPoint, b: SelPoint): boolean =>
  a.col === b.col && a.row === b.row;

/**
 * Move the active end by one word or to the line edge, crossing into an adjacent
 * row when a word-wise move runs off the current row (wrapped commands).
 */
export function moveActiveEnd(
  buf: SelectionBuffer,
  p: SelPoint,
  unit: SelectUnit,
  dir: SelectDir,
): SelPoint {
  let { col, row } = p;

  if (unit === "line") {
    return dir === "left"
      ? { col: 0, row }
      : { col: buf.contentLen(row), row };
  }

  if (dir === "left") {
    // At the start of a row: hop to the end of the previous row's content first.
    if (col <= 0 && row > 0) {
      row -= 1;
      col = buf.contentLen(row);
    }
    return { col: wordBoundaryLeft(buf.lineText(row), col), row };
  }

  // dir === "right"
  if (col >= buf.contentLen(row) && row < buf.lastRow) {
    row += 1;
    col = 0;
  }
  // Clamp to content length: row text is padded with trailing spaces to the
  // full terminal width, and wordBoundaryRight would otherwise skip that
  // padding and select empty cells past the end of the line.
  const len = buf.contentLen(row);
  return { col: Math.min(wordBoundaryRight(buf.lineText(row), col), len), row };
}

/**
 * Compute the next selection range and state from the previous state.
 *
 * - When there is no prior state, or the live selection was cleared out from
 *   under us, the selection re-seeds with both endpoints at the cursor.
 * - Only the `active` end moves; `anchor` is fixed for the life of the gesture.
 * - When `active` collapses back onto `anchor`, the selection is cleared
 *   (`range === null`).
 */
export function computeSelection(
  prev: SelectionState | null,
  hasLiveSelection: boolean,
  cursor: SelPoint,
  buf: SelectionBuffer,
  unit: SelectUnit,
  dir: SelectDir,
): { range: SelectionRange | null; state: SelectionState | null } {
  const base: SelectionState =
    prev && hasLiveSelection
      ? prev
      : { anchor: { ...cursor }, active: { ...cursor } };

  const active = moveActiveEnd(buf, base.active, unit, dir);

  if (samePoint(active, base.anchor)) {
    return { range: null, state: null };
  }

  const next: SelectionState = { anchor: base.anchor, active };
  const [start, end] = orderPoints(next.anchor, next.active);
  const length = (end.row - start.row) * buf.cols + (end.col - start.col);

  if (length <= 0) {
    return { range: null, state: null };
  }

  return {
    range: { startCol: start.col, startRow: start.row, length },
    state: next,
  };
}
