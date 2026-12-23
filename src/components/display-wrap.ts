import stringWidth from 'string-width';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export type DisplayRun = { text: string };
export type WrapOptions = { allowOverflow?: boolean };

function sameStyle<T extends DisplayRun>(a: T, b: T): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  for (const key of Object.keys(left)) if (key !== 'text' && left[key] !== right[key]) return false;
  for (const key of Object.keys(right)) if (key !== 'text' && left[key] !== right[key]) return false;
  return true;
}

/** Wrap before rendering terminal links, so controls and grapheme clusters stay intact. */
export function wrapDisplayRuns<T extends DisplayRun>(runs: T[], width: number, options?: WrapOptions): T[][] {
  width = Math.max(1, width);
  const lines: T[][] = [[]];
  let used = 0;
  const pendingSpaces: { run: T; text: string; size: number }[] = [];
  let pendingSpaceWidth = 0;
  const word: { run: T; text: string; size: number }[] = [];
  let wordWidth = 0;

  const clearSpaces = () => {
    pendingSpaces.length = 0;
    pendingSpaceWidth = 0;
  };
  const newline = () => {
    lines.push([]);
    used = 0;
    clearSpaces();
  };
  const append = (run: T, text: string, size = stringWidth(text)) => {
    const line = lines.at(-1)!;
    const last = line.at(-1);
    // Keep source styling on every physical line without leaking styles across plain runs.
    if (last && sameStyle(last, run)) last.text += text;
    else line.push({ ...run, text });
    used += size;
  };
  const flushWord = () => {
    if (!word.length) return;
    if (used && used + pendingSpaceWidth + wordWidth <= width) {
      for (const space of pendingSpaces) append(space.run, space.text, space.size);
      clearSpaces();
      for (const piece of word) append(piece.run, piece.text, piece.size);
    } else {
      if (used) newline();
      else clearSpaces();
      if (wordWidth <= width) {
        for (const piece of word) append(piece.run, piece.text, piece.size);
      } else {
        for (const piece of word) {
          for (const { segment } of segmenter.segment(piece.text)) {
            const size = stringWidth(segment);
            if (size > width) {
              if (!options?.allowOverflow) throw new RangeError('Grapheme wider than display column');
              if (used) newline();
              append(piece.run, segment, size);
              continue;
            }
            if (used && used + size > width) newline();
            append(piece.run, segment, size);
          }
        }
      }
    }
    word.length = 0;
    wordWidth = 0;
  };

  for (const run of runs) {
    for (const token of run.text.match(/\n|[^\S\n]+|[^\s]+/gu) ?? []) {
      if (token === '\n') {
        flushWord();
        newline();
        continue;
      }
      if (/^\s+$/u.test(token)) {
        flushWord();
        if (used) {
          const size = stringWidth(token);
          pendingSpaces.push({ run, text: token, size });
          pendingSpaceWidth += size;
        }
        continue;
      }
      const size = stringWidth(token);
      word.push({ run, text: token, size });
      wordWidth += size;
    }
  }
  flushWord();
  return lines;
}

export function wrapDisplayText(text: string, width: number, options?: WrapOptions): string[] {
  return wrapDisplayRuns([{ text }], width, options).map(line => line.map(run => run.text).join(''));
}

function walkWrappedText(text: string, width: number, visit: (row: string, index: number, sourceOffset: number) => boolean): number {
  width = Math.max(1, width);
  let row = '';
  let rowWidth = 0;
  let rowStart: number | undefined;
  let rowIndex = 0;
  let spaces = '';
  let spacesWidth = 0;
  let spacesStart = 0;
  let word: Array<{ text: string; offset: number }> = [];
  let wordWidth = 0;
  let longWord = false;
  const flushRow = (nextRowStart?: number) => {
    const stop = visit(row, rowIndex, rowStart ?? nextRowStart ?? 0);
    rowIndex += 1;
    row = '';
    rowWidth = 0;
    spaces = '';
    spacesWidth = 0;
    rowStart = nextRowStart;
    return stop;
  };
  const flushWord = () => {
    if (!word.length) return false;
    if (rowWidth && rowWidth + spacesWidth + wordWidth <= width) {
      if (spaces) append(spaces, spacesWidth, spacesStart);
      for (const piece of word) append(piece.text, stringWidth(piece.text), piece.offset);
      spaces = '';
      spacesWidth = 0;
    } else {
      if (rowWidth && flushRow()) return true;
      spaces = '';
      spacesWidth = 0;
      if (wordWidth <= width) {
        for (const piece of word) append(piece.text, stringWidth(piece.text), piece.offset);
      } else {
        for (const segment of word) {
          const size = stringWidth(segment.text);
          if (rowWidth && rowWidth + size > width && flushRow()) return true;
          append(segment.text, size, segment.offset);
        }
      }
    }
    word = [];
    wordWidth = 0;
    return false;
  };
  const append = (value: string, size: number, sourceOffset: number) => {
    if (!row) rowStart = sourceOffset;
    row += value;
    rowWidth += size;
  };

  for (const { segment, index } of segmenter.segment(text)) {
    if (segment === '\n') {
      if (!longWord && flushWord()) return rowIndex;
      longWord = false;
      if (flushRow(index + segment.length)) return rowIndex;
    } else if (/^\s+$/u.test(segment)) {
      if (!longWord && flushWord()) return rowIndex;
      longWord = false;
      if (rowWidth) {
        const segmentWidth = stringWidth(segment);
        if (!spaces) spacesStart = index;
        if (spacesWidth + segmentWidth <= width) spaces += segment;
        else spaces = '';
        spacesWidth = Math.min(width + 1, spacesWidth + segmentWidth);
      }
    } else {
      const segmentWidth = stringWidth(segment);
      if (longWord) {
        if (rowWidth && rowWidth + segmentWidth > width && flushRow()) return rowIndex;
        append(segment, segmentWidth, index);
        continue;
      }
      word.push({ text: segment, offset: index });
      wordWidth += segmentWidth;
      if (wordWidth > width) {
        if (rowWidth && flushRow()) return rowIndex;
        spaces = '';
        spacesWidth = 0;
        for (const part of word) {
          const partWidth = stringWidth(part.text);
          if (rowWidth && rowWidth + partWidth > width && flushRow()) return rowIndex;
          append(part.text, partWidth, part.offset);
        }
        word = [];
        wordWidth = 0;
        longWord = true;
      }
    }
  }
  if (!longWord && flushWord()) return rowIndex;
  visit(row, rowIndex, rowStart ?? text.length);
  return rowIndex + 1;
}

type TextRowCheckpoint = { offset: number; row: number };
type TextRowLayout = { totalRows: number; checkpoints: TextRowCheckpoint[] };
const textRowLayouts = new WeakMap<object, Map<number, Map<string, TextRowLayout>>>();
const CHECKPOINT_LOGICAL_LINES = 64;

function buildTextRowLayout(text: string, width: number): TextRowLayout {
  const checkpoints: TextRowCheckpoint[] = [{ offset: 0, row: 0 }];
  const totalRows = walkWrappedText(text, width, (_row, index, offset) => {
    if (index && index % CHECKPOINT_LOGICAL_LINES === 0) checkpoints.push({ offset, row: index });
    return false;
  });
  return { totalRows, checkpoints };
}

function rowLayout(text: string, width: number, cacheKey?: object): TextRowLayout {
  width = Math.max(1, width);
  if (!cacheKey || text.length < 1_024) return buildTextRowLayout(text, width);
  let widths = textRowLayouts.get(cacheKey);
  if (!widths) {
    widths = new Map();
    textRowLayouts.set(cacheKey, widths);
  }
  let sources = widths.get(width);
  if (!sources) {
    sources = new Map();
    widths.set(width, sources);
  }
  let layout = sources.get(text);
  if (!layout) {
    layout = buildTextRowLayout(text, width);
    sources.set(text, layout);
    while (sources.size > 4) sources.delete(sources.keys().next().value!);
  }
  return layout;
}

function textWindowFromLayout(text: string, width: number, rowOffset: number, rowLimit: number, layout: TextRowLayout): string[] {
  let low = 0;
  let high = layout.checkpoints.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (layout.checkpoints[middle]!.row <= rowOffset) low = middle + 1;
    else high = middle;
  }
  const checkpoint = layout.checkpoints[Math.max(0, low - 1)]!;
  const skippedRows = rowOffset - checkpoint.row;
  const rows: string[] = [];
  walkWrappedText(text.slice(checkpoint.offset), width, (row, index) => {
    if (index >= skippedRows) rows.push(row);
    return rows.length >= rowLimit;
  });
  return rows;
}

export function countWrappedDisplayText(text: string, width: number, cacheKey?: object): number {
  if (/^[\x20-\x7e]*$/.test(text)) return countAsciiWrappedLine(text, Math.max(1, width));
  return rowLayout(text, width, cacheKey).totalRows;
}

function countAsciiWrappedLine(text: string, width: number): number {
  if (!text) return 1;
  let rows = 1;
  let used = 0;
  let pendingSpaces = 0;
  for (const token of text.match(/\s+|\S+/g) ?? []) {
    if (/^\s+$/.test(token)) {
      if (used) pendingSpaces += token.length;
      continue;
    }
    if (used && used + pendingSpaces + token.length <= width) {
      used += pendingSpaces + token.length;
      pendingSpaces = 0;
      continue;
    }
    pendingSpaces = 0;
    if (used) {
      rows += 1;
      used = 0;
    }
    if (token.length > width) {
      const wrappedRows = Math.ceil(token.length / width);
      rows += wrappedRows - 1;
      used = token.length % width || width;
    } else {
      used = token.length;
    }
  }
  return rows;
}

/** Wrap only the requested display rows, avoiding a full line array for long messages. */
export function wrapDisplayTextWindow(text: string, width: number, rowOffset: number, rowLimit: number, cacheKey?: object): string[] {
  rowOffset = Math.max(0, Math.trunc(rowOffset));
  rowLimit = Math.max(0, Math.trunc(rowLimit));
  if (!rowLimit) return [];
  if (!cacheKey) {
    const rows: string[] = [];
    walkWrappedText(text, width, (row, index) => {
      if (index >= rowOffset) rows.push(row);
      return rows.length >= rowLimit;
    });
    return rows;
  }
  const layout = rowLayout(text, width, cacheKey);
  if (rowOffset >= layout.totalRows) return [];
  return textWindowFromLayout(text, Math.max(1, width), rowOffset, rowLimit, layout);
}
