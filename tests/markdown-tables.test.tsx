import React from 'react';
import { renderToString } from 'ink';
import { stripVTControlCharacters } from 'node:util';
import stringWidth from 'string-width';
import { expect, it } from 'vitest';
import { MarkdownText } from '../src/components/TranscriptMarkdown.js';

const clean = (source: string, width: number) => stripVTControlCharacters(renderToString(<MarkdownText source={source} width={width} />, { columns: width }));
for (const width of [30, 60, 120]) it(`preserves complete styled cells, long headings, Unicode and borders at ${width} columns`, () => {
  const source = '| LongHeading_ENDHEADER | Center | Right |\n| :--- | :---: | ---: |\n| **bold value ENDMARKER** | `code/path/without/breaks/ENDPATH` | [docs](https://example.com) |\n| é 👩‍👩‍👧‍👦 漢字 🇵🇱 ENDUNICODE | short | |';
  const rendered = clean(source, width); const lines = rendered.split('\n');
  for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(width);
  const rows = lines.filter(line => line.startsWith('│'));
  const columns = [0, 1, 2].map(index => rows.map(line => line.split('│')[index + 1]!.trim()).join(''));
  expect(columns[0]).toContain('ENDHEADER'); expect(columns[0]).toContain('ENDMARKER'); expect(columns[0]).toContain('é'); expect(columns[0]).toContain('👩‍👩‍👧‍👦'); expect(columns[0]).toContain('ENDUNICODE');
  expect(columns[1]).toContain('code/path/without/breaks/ENDPATH'); expect(columns[2]).toContain('docs');
  expect(rendered).not.toContain('https://example.com'); expect(rendered).not.toContain('…');
  const widths = rows.map(line => line.split('│').slice(1, -1).map(cell => stringWidth(cell)));
  for (const row of widths) expect(row).toEqual(widths[0]);
  for (const line of lines.filter(line => /^[┌├└]/.test(line))) expect(stringWidth(line)).toBe(stringWidth(rows[0]));
});
it('aligns each physical line, pads shorter neighboring cells and preserves empty cells', () => {
  const text = clean('| L | C | R |\n| :--- | :---: | ---: |\n| a long long long value | mid | 12 |\n| | | |', 40);
  const rows = text.split('\n').filter(line => line.startsWith('│'));
  const values = rows.slice(1).map(line => line.split('│').slice(1, -1));
  expect(values[0][2]).toMatch(/\s+12 /); expect(values[0][1].trim()).toBe('mid');
  expect(values.at(-1)?.map(cell => cell.trim())).toEqual(['', '', '']);
});
it('wraps stacked and header-only fallback, escaped pipes and code pipes without losing content', () => {
  const source = '| HeadingA_ENDHEADER | B | C | D |\n| --- | --- | --- | --- |\n| escaped \\| pipe | `a|b` | /long/path/ENDPATH | ENDVALUE |';
  const text = clean(source, 18);
  const compact = text.replace(/[│\s]/g, '');
  expect(compact).toContain('HeadingA_ENDHEADER:escaped|pipe'); expect(compact).toContain('B:a|b'); expect(compact).toContain('ENDPATH'); expect(compact).toContain('ENDVALUE');
  for (const line of text.split('\n')) expect(stringWidth(line)).toBeLessThanOrEqual(18);
  const heading = clean('| VeryLongHeading_ENDHEADER |\n| --- |', 6);
  expect(heading.replace(/[│\s]/g, '')).toContain('VeryLongHeading_ENDHEADER');
});
