import React from 'react';
import { renderToString } from 'ink';
import { stripVTControlCharacters } from 'node:util';
import { expect, it } from 'vitest';
import { MarkdownText, markdownRows } from '../src/components/TranscriptMarkdown.js';
import { TranscriptBlocksView } from '../src/components/Transcript.js';
import { projectTranscript, measureTranscriptBlock } from '../src/ui/features/transcript-projection.js';

const fixtures = [
  '```text\n' + Array.from({ length: 50 }, (_, i) => `**literal-${i}**  [code](literal)`).join('\n') + '\n```\nafter',
  '## Long **heading** with [a link](https://example.com/long/path)\n\n12. A long numbered list item with 東京 and 👩🏽‍💻\n> quoted **bold** words\n---\nend',
  '| Name | Value |\n| --- | ---: |\n' + Array.from({ length: 30 }, (_, i) => `| **row ${i}** | [docs](https://example.com) |`).join('\n'),
];

for (const width of [18, 60]) for (const [index, source] of fixtures.entries()) {
  it(`preserves rendered Markdown rows at every window boundary: fixture ${index}, width ${width}`, () => {
    const render = (rowWindow?: { offset: number; rows: number }) => stripVTControlCharacters(renderToString(
      <MarkdownText source={source} width={width} rowWindow={rowWindow} />, { columns: width },
    )).split('\n').map(row => row.trimEnd());
    const full = render();
    for (let offset = 0; offset < full.length; offset++) {
      expect(render({ offset, rows: 3 }), `offset ${offset}`).toEqual(full.slice(offset, offset + 3));
    }
  });
}

it('reuses unchanged layout and mounts only visible rows of a 10k-row block', () => {
  const source = Array.from({ length: 10_000 }, (_, i) => `row-${i}`).join('\n');
  const owner = {};
  const rows = markdownRows(source, 60, owner);
  expect(markdownRows(source, 60, owner)).toBe(rows);
  const visible = stripVTControlCharacters(renderToString(
    <MarkdownText source={source} width={60} owner={owner} rowWindow={{ offset: 9000, rows: 3 }} />, { columns: 60 },
  )).split('\n').map(row => row.trimEnd());
  expect(visible).toEqual(['row-9000', 'row-9001', 'row-9002']);
  expect(markdownRows(source, 60, owner)).toBe(rows);
  expect(markdownRows(source + '\nnew row', 60, owner)).not.toBe(rows);
});

it('keeps links accessible, list markers muted, and inline code understated while wrapping nested list text', () => {
  const rows = markdownRows('  - Read `very_long_identifier_東京` and [documentation](https://example.com/long/path)', 20);
  const runs = rows.flatMap(row => row.runs);
  expect(runs.find(run => run.text === '• ')?.color).toBe('muted');
  expect(runs.filter(run => run.code).every(run => run.color === 'foreground')).toBe(true);
  expect(runs.filter(run => run.url).every(run => run.color === 'accent' && run.underline === true)).toBe(true);
  expect(runs.find(run => run.url)?.url).toBe('https://example.com/long/path');
  expect(rows.slice(1).every(row => row.runs.map(run => run.text).join('').startsWith('    '))).toBe(true);
});

it('separates headings and sections at normal widths, keeps lists compact, avoids double blanks, and stays compact when narrow', () => {
  const source = '# Title\nIntro\n\n\n## Next section\n- item 1\n  - nested\n- item 2\n```ts\nconst x = 1;\n```\nAfter';
  const rows = markdownRows(source, 60).map(row => row.runs.map(run => run.text).join(''));
  expect(rows).toEqual([
    'Title',
    ' ',
    'Intro',
    ' ',
    'Next section',
    ' ',
    '• item 1',
    '  • nested',
    '• item 2',
    ' ',
    '  const x = 1;',
    ' ',
    'After',
  ]);
  const h1 = markdownRows('# H1', 60)[0]!.runs.find(run => run.text === 'H1')!;
  const h2 = markdownRows('## H2', 60)[0]!.runs.find(run => run.text === 'H2')!;
  const h3 = markdownRows('### H3', 60)[0]!.runs.find(run => run.text === 'H3')!;
  const h4 = markdownRows('#### H4', 60)[0]!.runs.find(run => run.text === 'H4')!;
  expect([h1.bold, h1.color]).toEqual([true, 'primary']);
  expect([h2.bold, h2.color]).toEqual([true, 'secondary']);
  expect([h3.bold, h3.color]).toEqual([true, 'foreground']);
  expect([h4.bold, h4.color]).toEqual([true, 'foreground']);
  expect(markdownRows('Previous paragraph\n## Next section', 30).map(row => row.runs.map(run => run.text).join(''))).toEqual(['Previous paragraph', 'Next section']);
});

it.each(['codex', 'you', 'side', 'error', 'plan'] as const)('uses the same Markdown geometry in %s measurement and viewport rendering', role => {
  const text = fixtures[0]! + '\n' + fixtures[2]!;
  const blocks = projectTranscript([{ id: 1, role, text, spaceBefore: false }]);
  const block = blocks[0]!;
  const render = (rowWindows?: Map<string, { offset: number; rows: number; totalRows: number }>) => stripVTControlCharacters(renderToString(
    <TranscriptBlocksView blocks={blocks} outputsExpanded detailsExpanded width={60} rowWindows={rowWindows} />, { columns: 60 },
  )).split('\n').map(row => row.trimEnd());
  const full = render();
  expect(measureTranscriptBlock(block, 60, { outputsExpanded: true })).toBe(full.length);
  for (const offset of [0, 20, 52, full.length - 3]) {
    expect(render(new Map([[block.key, { offset, rows: 3, totalRows: full.length }]]))).toEqual(full.slice(offset, offset + 3));
  }
});
