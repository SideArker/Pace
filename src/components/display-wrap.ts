import stringWidth from 'string-width';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export type DisplayRun = { text: string };
/** Wrap before rendering terminal links, so controls and grapheme clusters stay intact. */
export function wrapDisplayRuns<T extends DisplayRun>(runs: T[], width: number): T[][] {
  width = Math.max(1, width);
  const lines: T[][] = [[]]; let used = 0;
  const newline = () => { lines.push([]); used = 0; };
  const append = (run: T, text: string) => {
    const line = lines.at(-1)!; const last = line.at(-1);
    // Keep source styling on every physical line.
    if (last && Object.keys(run).every(key => key === 'text' || (last as Record<string, unknown>)[key] === (run as Record<string, unknown>)[key])) last.text += text;
    else line.push({ ...run, text });
    used += stringWidth(text);
  };
  for (const run of runs) for (const token of run.text.match(/\n|[^\S\n]+|[^\s]+/gu) ?? []) {
    if (token === '\n') { newline(); continue; }
    const size = stringWidth(token);
    if (/^\s+$/u.test(token)) { if (used && used + size <= width) append(run, token); continue; }
    if (used && used + size > width) newline();
    if (size <= width) { append(run, token); continue; }
    for (const { segment } of segmenter.segment(token)) {
      const size = stringWidth(segment);
      if (size > width) throw new RangeError('Grapheme wider than display column');
      if (used + size > width) newline();
      append(run, segment);
    }
  }
  return lines;
}
export function wrapDisplayText(text: string, width: number): string[] {
  return wrapDisplayRuns([{ text }], width).map(line => line.map(run => run.text).join(''));
}
