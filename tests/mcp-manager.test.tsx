import React from 'react';
import { PassThrough, Writable } from 'node:stream';
import { render } from 'ink';
import { afterEach, expect, it, vi } from 'vitest';
import { McpManager, type McpManagerService } from '../src/components/McpManager.js';
import type { McpServerView } from '../src/core/mcp/index.js';

class Output extends Writable {
  isTTY = true;
  columns = 100;
  rows = 35;
  writes: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) { this.writes.push(chunk.toString()); done(); }
}
const instances: ReturnType<typeof render>[] = [];
afterEach(() => { for (const instance of instances.splice(0)) instance.unmount(); });

function view(partial: Partial<McpServerView> & { name: string }): McpServerView {
  return {
    enabled: true,
    owner: 'pace',
    scope: 'global',
    transport: { type: 'stdio', command: 'node', args: [] },
    authStatus: 'not_required',
    verification: { status: 'not_verified' },
    compatibility: { codex: { supported: true }, agy: { supported: true } },
    ...partial,
  };
}

async function manager(servers: McpServerView[] = [], width = 100, height = 34, extra?: Partial<McpManagerService>) {
  const list = vi.fn(async () => servers);
  const run = vi.fn<McpManagerService['run']>(async () => 'Saved');
  const test = extra?.test ? vi.fn(extra.test) : undefined;
  const onClose = vi.fn();
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: () => void; ref: () => void; unref: () => void };
  stdin.isTTY = true; stdin.setRawMode = () => {}; stdin.ref = () => {}; stdin.unref = () => {};
  const stdout = Object.assign(new Output(), { columns: width, rows: height + 1 });
  const service: McpManagerService = { list, run, ...(test ? { test } : {}) };
  const instance = render(<McpManager project="/project" width={width} height={height} onClose={onClose} service={service} />, {
    stdin, stdout, stderr: new PassThrough(), patchConsole: false, alternateScreen: false, maxFps: 1000,
  });
  instances.push(instance);
  const settle = async () => { await new Promise(resolve => setTimeout(resolve, 10)); await instance.waitUntilRenderFlush(); };
  await settle();
  return {
    run, list, test, onClose, instance,
    frame: () => stdout.writes.join(''),
    async send(input: string) {
      stdout.writes.length = 0; stdin.write(input);
      if (input === '\x1b') await new Promise(resolve => setTimeout(resolve, 60));
      await settle();
    },
    async field(input: string) { stdin.write(input); await settle(); stdout.writes.length = 0; stdin.write('\r'); await settle(); },
  };
}

it('adds a stdio server through fields, preserving literal arguments and keeping environment values out of review', async () => {
  const ui = await manager();
  expect(ui.frame()).toContain('No external MCP servers configured');
  await ui.send('\r'); // Add server
  await ui.field('local-server');
  await ui.send('\r'); // stdio
  await ui.field('/path with spaces/node');
  await ui.field('one argument with spaces; $(never-run)');
  await ui.send('\r'); // No more arguments
  await ui.field('TEST_TOKEN=private-value');
  await ui.send('\r'); // No more environment variables
  expect(ui.frame()).toContain('Save local-server');
  expect(ui.frame()).toContain('TEST_TOKEN');
  expect(ui.frame()).not.toContain('private-value');
  expect(ui.run).not.toHaveBeenCalled();
  await ui.send('\r');
  expect(ui.run).toHaveBeenCalledWith([
    'add', 'local-server', '--env', 'TEST_TOKEN=private-value', '--', '/path with spaces/node', 'one argument with spaces; $(never-run)',
  ], '/project', expect.objectContaining({ signal: expect.any(AbortSignal), onOutput: expect.any(Function) }));
  expect(ui.frame()).toContain('Server changes apply to the next turn');
  expect(ui.list).toHaveBeenCalledTimes(2);
});

it('adds an HTTP server and validates the bearer environment variable before review', async () => {
  const ui = await manager();
  await ui.send('\r'); await ui.field('remote-server');
  await ui.send('\x1b[B'); await ui.send('\r'); // HTTP
  await ui.field('https://example.com/mcp');
  await ui.field('MCP_TOKEN');
  expect(ui.frame()).toContain('Token from environment: MCP_TOKEN');
  await ui.send('\r');
  expect(ui.run.mock.calls[0]?.[0]).toEqual(['add', 'remote-server', '--url', 'https://example.com/mcp', '--bearer-token-env-var', 'MCP_TOKEN']);
});

it('rejects duplicate and reserved names and allows cancelling setup without changing configuration', async () => {
  const ui = await manager([view({ name: 'existing' })]);
  await ui.send('\x1b[B'); await ui.send('\r'); // Add server
  await ui.field('pace_memory');
  expect(ui.frame()).toContain('reserved');
  await ui.send('\x1b');
  await ui.send('\x1b[B'); await ui.send('\r'); // Re-open Add server cleanly
  await ui.field('existing');
  expect(ui.frame()).toContain('That server already exists');
  await ui.send('\x1b');
  expect(ui.run).not.toHaveBeenCalled();
  expect(ui.onClose).not.toHaveBeenCalled();
  await ui.send('\x1b');
  expect(ui.onClose).toHaveBeenCalledOnce();
});

it('switches agent view, runs independent test, and requires explicit confirmation before removal', async () => {
  const testFn = vi.fn(async () => ({
    status: 'verified_independent' as const,
    tools: ['pace_echo'],
    detail: 'Verified independently (1 tool).',
  }));
  const ui = await manager([view({ name: 'existing' })], 100, 34, { test: testFn });
  expect(ui.frame()).toContain('Agent [Codex]');
  await ui.send('\x1b[C'); // Right arrow -> switch to AGY
  expect(ui.frame()).toContain('Agent [AGY]');

  await ui.send('\r'); // Open actions for existing
  await ui.send('\r'); // Test connection
  expect(testFn).toHaveBeenCalledWith('existing', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(ui.frame()).toContain('Verified independently');

  // Open actions -> Disable (1) -> Remove (2) -> Keep (default) -> Remove -> Confirm
  await ui.send('\r'); await ui.send('\x1b[B'); await ui.send('\x1b[B'); await ui.send('\r');
  expect(ui.frame()).toContain('Remove existing from your Pace MCP registry');
  await ui.send('\r'); // Default: keep -> returns to actions screen
  expect(ui.run).not.toHaveBeenCalled();
  await ui.send('\x1b[B'); await ui.send('\x1b[B'); await ui.send('\r'); await ui.send('\x1b[B'); await ui.send('\r');
  expect(ui.run.mock.calls[0]?.[0]).toEqual(['remove', 'existing']);
});

it('streams OAuth output, cancels pending login with Escape, and supports migrating unmigrated Codex entries', async () => {
  const ui = await manager([
    view({ name: 'remote', transport: { type: 'http', url: 'https://example.com/mcp' } }),
    view({ name: 'legacy-codex', owner: 'codex-config', transport: { type: 'http', url: 'https://legacy.example.com/mcp' }, authStatus: 'auth_required' }),
  ]);
  ui.run.mockImplementationOnce(async (_args, _project, options) => {
    options?.onOutput?.('Authenticate: https://example.com/oauth\n');
    await new Promise<void>((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    return '';
  });
  // remote actions: Disable (0), Log in with OAuth (1)
  await ui.send('\r'); await ui.send('\x1b[B'); await ui.send('\r');
  expect(ui.run.mock.calls[0]?.[0]).toEqual(['login', 'remote']);
  expect(ui.frame()).toContain('https://example.com/oauth');
  await ui.send('\x1b');
  expect(ui.run.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  expect(ui.frame()).toContain('MCP operation cancelled');
  expect(ui.onClose).not.toHaveBeenCalled();

  // Select legacy-codex -> Migrate to Pace
  ui.run.mockResolvedValueOnce('Imported: legacy-codex');
  await ui.send('\x1b[B'); await ui.send('\r'); await ui.send('\r');
  expect(ui.run.mock.calls[1]?.[0]).toEqual(['migrate']);
});

it.each([40, 80, 140])('keeps MCP choices and navigation visible at %i columns', async width => {
  const ui = await manager([], width, 18);
  expect(ui.frame()).toContain('Add server');
  expect(ui.frame()).toContain('Esc close');
  await ui.send('\r');
  expect(ui.frame()).toContain('Enter');
  expect(ui.frame()).toContain('Esc cancel');
  await ui.send('\x1b');
  await ui.send('\x1b');
  expect(ui.onClose).toHaveBeenCalledOnce();
});
