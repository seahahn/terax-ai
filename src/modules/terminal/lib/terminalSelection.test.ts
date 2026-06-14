import { describe, expect, it } from "vitest";
import {
  computeSelection,
  moveActiveEnd,
  orderPoints,
  wordBoundaryLeft,
  wordBoundaryRight,
  type SelectionBuffer,
  type SelectionState,
  type SelPoint,
} from "./terminalSelection";

// A single-row buffer holding one rendered command line. This mirrors the
// scenario from the bug report (one prompt line, no wrapping).
const LINE = "gahn@GyeonghoAhn terax-ai % pnpm tauri build";
// Column landmarks (0-based) within LINE:
const COL_PNPM = LINE.indexOf("pnpm"); // 28
const COL_TAURI = LINE.indexOf("tauri"); // 33
const COL_BUILD = LINE.indexOf("build"); // 39
const COL_END = LINE.length; // 44

function singleLineBuffer(text: string, cols = 80): SelectionBuffer {
  return {
    cols,
    lineText: (row) => (row === 0 ? text.padEnd(cols, " ") : ""),
    contentLen: (row) => (row === 0 ? text.length : 0),
    lastRow: 0,
  };
}

const at = (col: number, row = 0): SelPoint => ({ col, row });

describe("wordBoundaryLeft", () => {
  it("jumps to the start of the word to the left", () => {
    expect(wordBoundaryLeft(LINE, COL_END)).toBe(COL_BUILD);
    expect(wordBoundaryLeft(LINE, COL_BUILD)).toBe(COL_TAURI);
    expect(wordBoundaryLeft(LINE, COL_TAURI)).toBe(COL_PNPM);
  });

  it("clamps at column 0", () => {
    expect(wordBoundaryLeft(LINE, 0)).toBe(0);
  });
});

describe("wordBoundaryRight", () => {
  it("jumps to the start of the next word", () => {
    expect(wordBoundaryRight(LINE, COL_PNPM)).toBe(COL_TAURI);
    expect(wordBoundaryRight(LINE, COL_TAURI)).toBe(COL_BUILD);
  });

  it("stops at the end of the line", () => {
    expect(wordBoundaryRight(LINE, COL_BUILD)).toBe(COL_END);
    expect(wordBoundaryRight(LINE, COL_END)).toBe(COL_END);
  });
});

describe("orderPoints", () => {
  it("orders same-row points by column", () => {
    expect(orderPoints(at(10), at(4))).toEqual([at(4), at(10)]);
  });

  it("orders cross-row points by row first", () => {
    expect(orderPoints(at(2, 1), at(40, 0))).toEqual([at(40, 0), at(2, 1)]);
  });
});

describe("moveActiveEnd", () => {
  const buf = singleLineBuffer(LINE);

  it("moves the active end one word left", () => {
    expect(moveActiveEnd(buf, at(COL_END), "word", "left")).toEqual(
      at(COL_BUILD),
    );
  });

  it("moves the active end one word right", () => {
    expect(moveActiveEnd(buf, at(COL_PNPM), "word", "right")).toEqual(
      at(COL_TAURI),
    );
  });

  it("line-left snaps to column 0, line-right to content end", () => {
    expect(moveActiveEnd(buf, at(COL_TAURI), "line", "left")).toEqual(at(0));
    expect(moveActiveEnd(buf, at(COL_TAURI), "line", "right")).toEqual(
      at(COL_END),
    );
  });
});

describe("computeSelection — word selection (regression for PER-17)", () => {
  const buf = singleLineBuffer(LINE);

  it("selects one word on the first Shift+Option+Left from end", () => {
    const { range, state } = computeSelection(
      null,
      false,
      at(COL_END),
      buf,
      "word",
      "left",
    );
    // 'build'
    expect(range).toEqual({ startCol: COL_BUILD, startRow: 0, length: 5 });
    expect(state).toEqual({ anchor: at(COL_END), active: at(COL_BUILD) });
  });

  it("EXTENDS to two words on the second Shift+Option+Left (not the whole line)", () => {
    const first = computeSelection(null, false, at(COL_END), buf, "word", "left");
    const { range, state } = computeSelection(
      first.state,
      true,
      at(COL_END),
      buf,
      "word",
      "left",
    );
    // 'tauri build' — the previously broken case selected the entire line here.
    expect(range).toEqual({
      startCol: COL_TAURI,
      startRow: 0,
      length: COL_END - COL_TAURI,
    });
    expect(state).toEqual({ anchor: at(COL_END), active: at(COL_TAURI) });
  });

  it("EXTENDS rightward word-by-word from a word start", () => {
    const first = computeSelection(null, false, at(COL_PNPM), buf, "word", "right");
    // 'pnpm '
    expect(first.range).toEqual({
      startCol: COL_PNPM,
      startRow: 0,
      length: COL_TAURI - COL_PNPM,
    });

    const second = computeSelection(
      first.state,
      true,
      at(COL_PNPM),
      buf,
      "word",
      "right",
    );
    // 'pnpm tauri ' — not 'gahn@...% ' as in the bug report.
    expect(second.range).toEqual({
      startCol: COL_PNPM,
      startRow: 0,
      length: COL_BUILD - COL_PNPM,
    });
    expect(second.state).toEqual({
      anchor: at(COL_PNPM),
      active: at(COL_BUILD),
    });
  });

  it("shrinks back and clears when the active end collapses onto the anchor", () => {
    // Anchor at end, extend left once to 'build'...
    const extended = computeSelection(null, false, at(COL_END), buf, "word", "left");
    // ...then reverse direction so active returns past the anchor.
    const reversed = computeSelection(
      extended.state,
      true,
      at(COL_END),
      buf,
      "word",
      "right",
    );
    // active moves 'build' -> end, landing back on the anchor -> selection cleared.
    expect(reversed.range).toBeNull();
    expect(reversed.state).toBeNull();
  });

  it("re-seeds from the cursor when the live selection was cleared externally", () => {
    const stale: SelectionState = {
      anchor: at(COL_PNPM),
      active: at(COL_TAURI),
    };
    const { range, state } = computeSelection(
      stale,
      false, // hasLiveSelection = false -> ignore stale state
      at(COL_END),
      buf,
      "word",
      "left",
    );
    expect(state?.anchor).toEqual(at(COL_END));
    expect(range).toEqual({ startCol: COL_BUILD, startRow: 0, length: 5 });
  });
});

describe("computeSelection — line selection", () => {
  const buf = singleLineBuffer(LINE);

  it("Shift+Cmd+Left selects from the cursor to the start of the line", () => {
    const { range } = computeSelection(
      null,
      false,
      at(COL_END),
      buf,
      "line",
      "left",
    );
    expect(range).toEqual({ startCol: 0, startRow: 0, length: COL_END });
  });
});

describe("computeSelection — word selection across wrapped rows", () => {
  // Two-row wrapped command: row 0 ends with "build", row 1 starts with "extra".
  const ROW0 = "gahn@host % pnpm tauri build";
  const ROW1 = "extra args here";
  const cols = ROW0.length; // row 0 exactly fills the width
  const buf: SelectionBuffer = {
    cols,
    lineText: (row) =>
      (row === 0 ? ROW0 : row === 1 ? ROW1 : "").padEnd(cols, " "),
    contentLen: (row) => (row === 0 ? ROW0.length : row === 1 ? ROW1.length : 0),
    lastRow: 1,
  };

  it("crosses from the start of row 1 into the last word of row 0", () => {
    // Active sits at column 0 of row 1; one word-left should hop to "build" on row 0.
    const moved = moveActiveEnd(buf, at(0, 1), "word", "left");
    expect(moved).toEqual(at(ROW0.indexOf("build"), 0));
  });

  it("crosses from the end of row 0 into the first word of row 1", () => {
    const moved = moveActiveEnd(buf, at(ROW0.length, 0), "word", "right");
    expect(moved).toEqual(at(ROW1.indexOf("args"), 1));
  });
});
