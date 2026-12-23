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
  const element = MarkdownText({ source, width: 60, owner, rowWindow: { offset: 9000, rows: 3 } });
  expect(element.props.children).toHaveLength(3);
  expect(markdownRows(source, 60, owner)).toBe(rows);
  expect(markdownRows(source + '\nnew row', 60, owner)).not.toBe(rows);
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
