import stringWidth from "string-width";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export type RowSelectionSpan = { startCol: number; endCol: number };

export type BlockSelection = {
  blockIndex: number;
  startBlockIndex: number;
  endBlockIndex: number;
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
};

export function selectionSpanForRow(
  selection: BlockSelection | undefined,
  blockRow: number,
): RowSelectionSpan | undefined {
  if (!selection) return undefined;
  const isStartBlock = selection.blockIndex === selection.startBlockIndex;
  const isEndBlock = selection.blockIndex === selection.endBlockIndex;
  if (isStartBlock && blockRow < selection.startRow) return undefined;
  if (isEndBlock && blockRow > selection.endRow) return undefined;
  const startCol = isStartBlock && blockRow === selection.startRow ? selection.startCol : 0;
  const endCol = isEndBlock && blockRow === selection.endRow ? selection.endCol : Number.MAX_SAFE_INTEGER;
  if (endCol <= startCol) return undefined;
  return { startCol, endCol };
}

export function sameBlockSelection(a: BlockSelection | undefined, b: BlockSelection | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.blockIndex === b.blockIndex
    && a.startBlockIndex === b.startBlockIndex
    && a.endBlockIndex === b.endBlockIndex
    && a.startRow === b.startRow
    && a.startCol === b.startCol
    && a.endRow === b.endRow
    && a.endCol === b.endCol;
}

/** Split `text` into before/selected/after spans by display columns without splitting wide graphemes. */
export function sliceGraphemesByColumns(
  text: string,
  startCol: number,
  endCol: number,
): { before: string; selected: string; after: string } {
  const start = Math.max(0, startCol);
  const end = Math.max(start, endCol);
  if (end <= start) return { before: text, selected: "", after: "" };
  let col = 0;
  let before = "";
  let selected = "";
  let after = "";
  for (const { segment } of segmenter.segment(text)) {
    const w = stringWidth(segment);
    const nextCol = col + w;
    if (nextCol <= start) before += segment;
    else if (col >= end) after += segment;
    else selected += segment;
    col = nextCol;
  }
  return { before, selected, after };
}
