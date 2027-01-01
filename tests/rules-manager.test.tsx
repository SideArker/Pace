import React from 'react';
import { PassThrough, Writable } from 'node:stream';
import { render } from 'ink';
import { afterEach, expect, it, vi } from 'vitest';
import { RulesManager } from '../src/components/RulesManager.js';
import { FocusProvider } from '../src/ui/input/index.js';
import type { RuleFile } from '../src/core/rules.js';

class Terminal extends Writable { isTTY = true; columns = 100; rows = 30; writes: string[] = []; override _write(chunk: Buffer, _: BufferEncoding, done: () => void) { this.writes.push(chunk.toString()); done(); } }
const instances: ReturnType<typeof render>[] = [];
afterEach(() => { for (const instance of instances.splice(0)) instance.unmount(); });
async function mount(width = 100, height = 28, files: RuleFile[] = [
  { path: '/codex/AGENTS.md', scope: 'Global', content: 'Global instructions' },
  { path: '/project/AGENTS.md', scope: 'Project', content: 'First line' },
]) {
  const service = { load: vi.fn().mockResolvedValue(files), save: vi.fn().mockResolvedValue(undefined) };
  const onClose = vi.fn(), onMemory = vi.fn(), onNewConversation = vi.fn().mockResolvedValue(undefined);
  const stdout = Object.assign(new Terminal(), { columns: width, rows: height + 1 });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const instance = render(<FocusProvider><RulesManager project="/project" width={width} height={height} service={service} onClose={onClose} onMemory={onMemory} onNewConversation={onNewConversation} /></FocusProvider>,
    { stdin, stdout, stderr: new PassThrough(), patchConsole: false, alternateScreen: false, maxFps: 1000, interactive: true }); instances.push(instance);
  const settle = async () => { await new Promise(resolve => setTimeout(resolve, 10)); await instance.waitUntilRenderFlush(); };
  await settle();
  return { service, stdout, onClose, onMemory, onNewConversation, instance, frame: () => stdout.writes.join(''), async send(text: string) { stdin.write(text); if (text === '\x1b') await new Promise(resolve => setTimeout(resolve, 70)); await settle(); } };
}

it('edits multiline instructions and saves only on Ctrl+S', async () => {
  const ui = await mount(); await ui.send('\r');
  expect(ui.frame()).toContain('/project/AGENTS.md');
  await ui.send('\r'); await ui.send('Second line');
  expect(ui.service.save).not.toHaveBeenCalled();
  await ui.send('\x13');
  expect(ui.service.save).toHaveBeenCalledWith(expect.objectContaining({ path: '/project/AGENTS.md' }), 'First line\nSecond line');
  expect(ui.frame()).toContain('Start a new conversation');
});

it('discards an unsaved draft and allows switching to Memory from the file list', async () => {
  const ui = await mount(); await ui.send('\r'); await ui.send(' draft'); await ui.send('\x1b');
  expect(ui.service.save).not.toHaveBeenCalled(); expect(ui.onClose).not.toHaveBeenCalled();
  await ui.send('\x1b[B'); await ui.send('\r'); expect(ui.onMemory).toHaveBeenCalledOnce();
});

it('keeps a rejected draft editable and exposes the save error', async () => {
  const ui = await mount(); ui.service.save.mockRejectedValue(new Error('File changed elsewhere'));
  await ui.send('\r'); await ui.send(' draft');
  await vi.waitFor(() => expect(ui.frame()).toContain('First line draft'));
  await ui.send('\x13');
  await vi.waitFor(() => {
    expect(ui.service.save).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'First line draft');
    expect(ui.frame()).toContain('File changed elsewhere');
  });
  await ui.send(' revised');
  // Wait for the editable draft to render before submitting the retry.
  await vi.waitFor(() => expect(ui.frame()).toContain('First line draft revised'));
  await ui.send('\x13');
  await vi.waitFor(() => {
    expect(ui.service.save).toHaveBeenCalledTimes(2);
    expect(ui.service.save).toHaveBeenLastCalledWith(expect.anything(), 'First line draft revised');
  });
  expect(ui.onClose).not.toHaveBeenCalled();
});

it.each([40, 80, 140])('keeps file navigation and the Memory link usable at %i columns', async width => {
  const ui = await mount(width, 10, [
    { path: '/project/AGENTS.md', scope: 'Project', content: 'Long rules\n'.repeat(100), shadowedBy: '/project/AGENTS.override.md' },
    { path: '/project/AGENTS.override.md', scope: 'Project', content: 'Override' },
  ]);
  expect(ui.frame()).toContain('overridden'); expect(ui.frame()).toContain('Esc close');
  await ui.send('\x1b[B'); await ui.send('\x1b[B'); await ui.send('\r');
  expect(ui.onMemory).toHaveBeenCalledOnce();
});

it('starts a new conversation only when explicitly selected', async () => {
  const ui = await mount();
  expect(ui.onNewConversation).not.toHaveBeenCalled();
  await ui.send('\x1b[B'); await ui.send('\x1b[B'); await ui.send('\r');
  expect(ui.onNewConversation).toHaveBeenCalledOnce();
});
