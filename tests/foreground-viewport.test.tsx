import React from 'react';
import { render, renderToString } from 'ink';
import { PassThrough, Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import stringWidth from 'string-width';
import { expect, it } from 'vitest';
import { QuestionPanel } from '../src/components/QuestionPanel.js';
import { questionDraft } from '../src/components/question-draft.js';
import { Transcript as TranscriptComponent } from "../src/components/Transcript.js";
import { foregroundPanel } from '../src/components/foreground-panel.js';

const questions = [{ id: 'long', header: 'Scope', question: 'Long question '.repeat(300) + 'END_QUESTION', options: [{ label: 'Option', description: 'Long option '.repeat(30) + 'END_OPTION' }], isOther: true, isSecret: false }];
class Output extends Writable { isTTY = true; columns = 80; rows = 24; writes: string[] = []; override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) { this.writes.push(chunk.toString()); done(); } }
async function mount(node: React.ReactNode, columns: number, rows: number) {
  const stdout = Object.assign(new Output(), { columns, rows }); const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const instance = render(node, { stdout, stdin, stderr: new PassThrough(), patchConsole: false, alternateScreen: false, maxFps: 1000, interactive: true }); await instance.waitUntilRenderFlush();
  return { instance, stdout, async send(text: string) { stdout.writes.length = 0; stdin.write(text); await new Promise(resolve => setTimeout(resolve, text === '\x1b' ? 100 : 10)); await instance.waitUntilRenderFlush(); }, frame: () => stripVTControlCharacters(stdout.writes.join('')) };
}
it('chooses a single foreground panel and lets an intentionally focused picker suspend pending questions', () => {
  const all = { approval: {}, question: {}, modelMenu: {}, approvalMenu: true, token: {}, outputsExpanded: true };
  expect(foregroundPanel(all)).toBe('approval'); expect(foregroundPanel({ ...all, approval: undefined })).toBe('question');
  expect(foregroundPanel({ ...all, pickerFocused: true })).toBe('picker'); expect(foregroundPanel({ token: {} })).toBe('search');
  expect(foregroundPanel({ outputsExpanded: true })).toBe('passive'); expect(foregroundPanel({})).toBe('passive');
});
for (const [width, height] of [[40, 10], [80, 24], [120, 40]]) it(`scrolls the full question while keeping controls visible at ${width}×${height}`, async () => {
  const state = questionDraft(questions);
  const node = <QuestionPanel questions={questions} draftState={state} width={width - 2} height={height - 1} onSubmit={() => {}} />;
  const initial = stripVTControlCharacters(renderToString(node, { columns: width - 2 }));
  expect(initial.split('\n').length).toBeLessThanOrEqual(height - 1); expect(initial).toContain('Ctrl+J newline'); expect(initial).toContain('Enter send');
  for (const line of initial.split('\n')) expect(stringWidth(line)).toBeLessThanOrEqual(width - 2);
  const ui = await mount(node, width, height);
  try { let seen = initial; for (let i = 0; i < 250; i++) { await ui.send('\x1b[6~'); seen += ui.frame(); } expect(seen).toContain('END_QUESTION'); expect(seen).toContain('END_OPTION'); expect(state.items.long.offset).toBeGreaterThan(0); }
  finally { ui.instance.unmount(); }
});
it('retains the complete tall Markdown table in an expanded entry for native scrollback', () => {
  const lines = [{ id: 1, role: 'plan' as const, text: '| Field | Value |\n| --- | --- |\n' + Array.from({ length: 40 }, (_, i) => `| row-${i} | long value ${i} ENDMARKER${i} |`).join('\n'), spaceBefore: false }];
  const output = stripVTControlCharacters(renderToString(<TranscriptComponent lines={lines} width={38} outputsExpanded detailsExpanded />, { columns: 38 }));
  expect(output.replace(/\s/g, '')).toContain('ENDMARKER39');
  expect(output).toContain('row-0'); expect(output).toContain('Execution plan');
  expect(output).not.toContain('Retained history');
});
it('renders the complete expanded activity beyond the old 12000-character tail cap', () => {
  const detail = 'START_ACTIVITY_MARKER\n' + 'Long output '.repeat(1600) + '\nEND_ACTIVITY_MARKER';
  const source = [{ id: 1, role: 'activity' as const, text: 'A long command '.repeat(12), spaceBefore: false, activity: { category: 'command' as const, completed: true, detail } }];
  const output = stripVTControlCharacters(renderToString(<TranscriptComponent lines={source} width={60} outputsExpanded detailsExpanded />, { columns: 60 }));
  expect(output).toContain('START_ACTIVITY_MARKER'); expect(output).toContain('END_ACTIVITY_MARKER');
});
