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
