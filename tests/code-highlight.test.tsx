import React from 'react';
import { renderToString } from 'ink';
import { stripVTControlCharacters } from 'node:util';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { ColorSchemeContext, getTheme } from '../src/shared/colors.js';
import { MarkdownText, markdownRows } from '../src/components/TranscriptMarkdown.js';
import { createHighlightState, highlightCodeLine } from '../src/components/markdown/code-highlight.js';

async function withTrueColor<T>(fn: () => T): Promise<T> {
  const chalk = (await import(createRequire(import.meta.resolve('ink')).resolve('chalk'))).default;
  const prev = chalk.level;
  chalk.level = 3;
  try { return fn(); }
  finally { chalk.level = prev; }
}

it('highlights Python tokens matching semantic theme keys including multi-line docstrings', () => {
  const state = createHighlightState();
  expect(highlightCodeLine('@dataclass', 'python', state)).toEqual([
    { text: '@dataclass', color: 'codeNumber' },
  ]);
  expect(highlightCodeLine('def dodaj(self, tytul: str) -> bool:', 'python', state)).toEqual([
    { text: 'def', color: 'codeKeyword' },
    { text: ' ', color: 'foreground' },
    { text: 'dodaj', color: 'codeFunction' },
    { text: '(self, tytul: ', color: 'foreground' },
    { text: 'str', color: 'codeType' },
    { text: ') -> ', color: 'foreground' },
    { text: 'bool', color: 'codeType' },
    { text: ':', color: 'foreground' },
  ]);
  expect(highlightCodeLine('"""', 'python', state)).toEqual([{ text: '"""', color: 'codeString' }]);
  expect(state.quote).toBe('"""');
  expect(highlightCodeLine('docstring body', 'python', state)).toEqual([{ text: 'docstring body', color: 'codeString' }]);
  expect(highlightCodeLine('"""', 'python', state)).toEqual([{ text: '"""', color: 'codeString' }]);
  expect(state.quote).toBeUndefined();
});

it('highlights TypeScript comments, keywords, functions, types, strings, and numbers across lines', () => {
  const state = createHighlightState();
  expect(highlightCodeLine('/* start', 'ts', state)).toEqual([{ text: '/* start', color: 'codeComment' }]);
  expect(state.inBlockComment).toBe(true);
  expect(highlightCodeLine('end */ const x: number = 42;', 'ts', state)).toEqual([
    { text: 'end */', color: 'codeComment' },
    { text: ' ', color: 'foreground' },
    { text: 'const', color: 'codeKeyword' },
    { text: ' x: ', color: 'foreground' },
    { text: 'number', color: 'codeType' },
    { text: ' = ', color: 'foreground' },
    { text: '42', color: 'codeNumber' },
    { text: ';', color: 'foreground' },
  ]);
  expect(state.inBlockComment).toBe(false);
});

it('leaves plain text fences unhighlighted and removes the language header row', () => {
  const rows = markdownRows('```python\nreturn True\n```', 40);
  const plain = rows.map(row => row.runs.map(run => run.text).join(''));
  expect(plain).toEqual([' ', '  return True', ' ']);
  expect(rows.every(row => row.codeBlock)).toBe(true);
  expect(plain.some(line => line.trim() === 'python')).toBe(false);

  const textRows = markdownRows('```text\nconst x = 1\n```', 40);
  expect(textRows[1]!.runs.every(run => run.color === undefined || run.color === 'foreground')).toBe(true);
});

it('paints full-width continuous code block backgrounds with syntax colors and no ANSI holes', async () => {
  await withTrueColor(() => {
    const output = renderToString(
      <ColorSchemeContext value="default">
        <MarkdownText source={'```python\ndef hi():\n    return True\n```\nafter'} width={32} />
      </ColorSchemeContext>,
      { columns: 32 },
    );
    const lines = output.split('\n');
    expect(lines).toHaveLength(5); // top pad, 2 code lines, bottom pad, "after"
    for (const line of lines.slice(0, 4)) {
      // Every code block row opens default codeBg (#1E293B -> 30;41;59) once and closes at end with \x1b[49m.
      expect(line.startsWith('\x1b[48;2;30;41;59m')).toBe(true);
      expect(line.endsWith('\x1b[49m')).toBe(true);
      expect(line.slice(0, -5)).not.toContain('\x1b[49m');
      expect(stripVTControlCharacters(line)).toHaveLength(32);
    }
    // Syntax foreground colors are present for keyword, function, literal.
    expect(lines[1]).toContain('\x1b[38;2;192;164;245mdef');
    expect(lines[1]).toContain('\x1b[38;2;121;184;255mhi');
    expect(lines[2]).toContain('\x1b[38;2;246;169;117mTrue');
    // Following prose line has no code background.
    expect(lines[4]).not.toContain('\x1b[48;');
  });
});

it('keeps cached markdownRows theme-agnostic and emits zero ANSI colors in mono mode', async () => {
  const owner = {};
  const source = '```python\nreturn None\n```';
  const before = markdownRows(source, 30, owner);
  expect(markdownRows(source, 30, owner)).toBe(before);

  await withTrueColor(() => {
    const mono = renderToString(
      <ColorSchemeContext value="mono"><MarkdownText owner={owner} source={source} width={30} /></ColorSchemeContext>,
      { columns: 30 },
    );
    expect(mono).not.toMatch(/\x1b\[(?:38|48);/);

    const christmas = renderToString(
      <ColorSchemeContext value="christmas"><MarkdownText owner={owner} source={source} width={30} /></ColorSchemeContext>,
      { columns: 30 },
    );
    expect(getTheme('normal', 'christmas').codeBg).toBe('#1F1215');
    expect(christmas).toContain('\x1b[48;2;31;18;21m');
  });
});
