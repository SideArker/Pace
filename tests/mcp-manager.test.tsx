import React from 'react';
import { PassThrough, Writable } from 'node:stream';
import { render } from 'ink';
import { afterEach, expect, it, vi } from 'vitest';
import { McpManager, type McpManagerService } from '../src/components/McpManager.js';
import type { McpAgentCapabilities, McpServerView, McpSessionAttachment } from '../src/core/mcp/index.js';
import type { AgentName } from '../src/shared/usage.js';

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
    id: `id-${partial.name}`,
    enabled: true,
    owner: 'pace',
    scope: 'global',
    transport: { type: 'stdio', command: 'node', args: [] },
    authStatus: 'not_required',
    verification: { status: 'not_verified' },
    fingerprint: `fp-${partial.name}-v1`,
    compatibility: {
      codex: { status: 'supported', supported: true },
      agy: { status: 'supported', supported: true },
    },
    ...partial,
  };
}

async function manager(
  servers: McpServerView[] = [],
  width = 100,
  height = 34,
  extra?: Partial<McpManagerService> & {
    sessionId?: string;
    capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
    sessionMcp?: Partial<Record<AgentName, McpSessionAttachment>>;
  },
) {
  let currentServers = servers;
  const list = vi.fn(async (_project: string, _signal?: AbortSignal, verifications?: ReadonlyMap<string, any>) =>
    currentServers.map(s => {
      const ver = verifications?.get(s.name) ?? (s.verification.status !== 'not_verified' ? s.verification : undefined);
      if (ver && (!ver.fingerprint || ver.fingerprint === s.fingerprint)) return { ...s, verification: ver };
      return { ...s, verification: { status: 'not_verified' as const } };
    }),
  );
  const run = vi.fn<McpManagerService['run']>(async () => 'Saved');
  const test = extra?.test ? vi.fn(extra.test) : undefined;
  const onClose = vi.fn();
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: () => void; ref: () => void; unref: () => void };
  stdin.isTTY = true; stdin.setRawMode = () => {}; stdin.ref = () => {}; stdin.unref = () => {};
  const stdout = Object.assign(new Output(), { columns: width, rows: height + 1 });
  const service: McpManagerService = { list, run, ...(test ? { test } : {}) };
  const instance = render(
    <McpManager
      project="/project"
      sessionId={extra?.sessionId}
      capabilitiesByAgent={extra?.capabilitiesByAgent}
      sessionMcp={extra?.sessionMcp}
      width={width}
      height={height}
      onClose={onClose}
      service={service}
    />,
    { stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false, maxFps: 1000 },
  );
  instances.push(instance);
  const settle = async () => { await new Promise(resolve => setTimeout(resolve, 10)); await instance.waitUntilRenderFlush(); };
  await settle();
  return {
    run, list, test, onClose, instance,
    setServers(next: McpServerView[]) { currentServers = next; },
    frame: () => stdout.writes.join(''),
    async send(input: string) {
      stdout.writes.length = 0; stdin.write(input);
      if (input === '\x1b') await new Promise(resolve => setTimeout(resolve, 60));
      await settle();
    },
    async field(input: string) { stdin.write(input); await settle(); stdout.writes.length = 0; stdin.write('\r'); await settle(); },
  };
}

it('adds a stdio server with scope/agent selection, literal arguments, and masked secret env input', async () => {
  const ui = await manager();
  expect(ui.frame()).toContain('No external MCP servers configured');
  expect(ui.frame()).toContain('capabilities not yet negotiated'); // Honest unknown when not provided
  await ui.send('\r'); // Add server
  await ui.field('local-server');
  await ui.send('\x1b[B'); await ui.send('\r'); // Scope: Project only
  await ui.send('\x1b[B'); await ui.send('\r'); // Agents: Codex only
  await ui.send('\r'); // Transport: stdio
  await ui.field('/path with spaces/node');
  await ui.field('one argument with spaces; $(never-run)');
  await ui.send('\r'); // No more arguments
  await ui.field('TEST_TOKEN'); // Env name
  // Secret env value entered in PasswordInput must NOT echo plaintext in terminal output!
  await ui.field('private-value-999');
  expect(ui.frame()).not.toContain('private-value-999');
  await ui.send('\r'); // No more environment variables
  expect(ui.frame()).toContain('Save local-server');
  expect(ui.frame()).toContain('Scope: project');
  expect(ui.frame()).toContain('Agents: codex');
  expect(ui.frame()).toContain('TEST_TOKEN');
  expect(ui.frame()).not.toContain('private-value-999');
  expect(ui.run).not.toHaveBeenCalled();
  await ui.send('\r');
  expect(ui.run).toHaveBeenCalledWith([
    'add', 'local-server', '--scope', 'project', '--agent', 'codex', '--env', 'TEST_TOKEN=private-value-999', '--', '/path with spaces/node', 'one argument with spaces; $(never-run)',
  ], '/project', expect.objectContaining({ signal: expect.any(AbortSignal), onOutput: expect.any(Function) }));
  expect(ui.frame()).toContain('Server changes apply to the next turn');
  expect(ui.list).toHaveBeenCalledTimes(2);
});

it('adds an HTTP server and validates the bearer environment variable before review', async () => {
  const ui = await manager([], 100, 34, {
    capabilitiesByAgent: { codex: { http: true, sse: false }, agy: { http: true, sse: false } },
  });
  expect(ui.frame()).toContain('Codex negotiated transports: stdio, HTTP (SSE unsupported)');
  await ui.send('\r'); await ui.field('remote-server');
  await ui.send('\r'); // Global scope
  await ui.send('\r'); // All compatible agents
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

it('distinguishes configured, verified independently, attached (unverified), verified available, auth-required, and invalidates verification on edit', async () => {
  const testFn = vi.fn(async () => ({
    status: 'verified_independent' as const,
    tools: ['pace_echo'],
    detail: 'Verified independently (1 tool).',
  }));
  const ui = await manager([
    view({ name: 'existing', transport: { type: 'http', url: 'https://a.example.com/mcp' } }),
    view({ name: 'verified-live', verification: { status: 'verified_in_session', fingerprint: 'fp-verified-live-v1' } }),
    view({ name: 'needs-auth', transport: { type: 'http', url: 'https://b.example.com/mcp' }, authStatus: 'oauth_expired' }),
  ], 140, 34, {
    sessionId: 'sess-1',
    test: testFn,
    capabilitiesByAgent: { codex: { http: true, sse: false }, agy: { http: true, sse: false } },
    sessionMcp: {
      codex: {
        sessionId: 'sess-1',
        agent: 'codex',
        lifecycle: 'active',
        servers: [{ name: 'existing', fingerprint: 'fp-existing-v1' }],
        updatedAt: '2026-12-16T00:00:00Z',
      },
    },
  });

  // Passing ACP descriptors is honestly labeled attached (tools unverified), distinct from verified_in_session!
  expect(ui.frame()).toContain('attached to active session (tools unverified)');
  expect(ui.frame()).not.toContain('existing · http · enabled · pace/global · available in session');
  expect(ui.frame()).toContain('verified available in session');
  expect(ui.frame()).toContain('auth required (expired)');

  // Test existing -> verified independently alongside session attachment
  await ui.send('\r'); // Open actions for existing
  await ui.send('\r'); // Test connection (index 0)
  expect(testFn).toHaveBeenCalledWith('existing', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(ui.frame()).toContain('verified independently (1 tools)');

  // Edit existing URL -> calls edit command AND invalidates BOTH verification AND session attachment!
  ui.setServers([
    view({ name: 'existing', transport: { type: 'http', url: 'https://c.example.com/mcp' }, fingerprint: 'fp-existing-v2' }),
    view({ name: 'verified-live', verification: { status: 'verified_in_session', fingerprint: 'fp-verified-live-v1' } }),
    view({ name: 'needs-auth', transport: { type: 'http', url: 'https://b.example.com/mcp' }, authStatus: 'oauth_expired' }),
  ]);
  await ui.send('\r'); // Open actions for existing
  await ui.send('\x1b[B'); await ui.send('\r'); // Edit server (index 1)
  await ui.send('\r'); // Edit URL (index 0)
  await ui.field('https://c.example.com/mcp');
  expect(ui.run.mock.calls[0]?.[0]).toEqual(['edit', 'existing', '--url', 'https://c.example.com/mcp']);
  expect(ui.frame()).not.toContain('verified independently');
  expect(ui.frame()).toContain('session attachment stale (config changed)');

  // Opening a different session (sess-2) MUST NOT show sess-1's attached status!
  const otherSessionUi = await manager([view({ name: 'existing' })], 100, 34, {
    sessionId: 'sess-2',
    sessionMcp: {
      codex: {
        sessionId: 'sess-1',
        agent: 'codex',
        lifecycle: 'completed',
        servers: [{ name: 'existing', fingerprint: 'fp-existing-v1' }],
        updatedAt: '2026-12-16T00:00:00Z',
      },
    },
  });
  expect(otherSessionUi.frame()).toContain('configured');
  expect(otherSessionUi.frame()).not.toContain('attached');

  // Switch agent view to AGY and confirm removal requires explicit confirmation
  await ui.send('\x1b[C');
  expect(ui.frame()).toContain('Agent [AGY]');
  await ui.send('\r'); // Open actions for existing: Test(0), Edit(1), Disable(2), Login(3), Logout(4), Remove(5)
  for (let i = 0; i < 5; i++) await ui.send('\x1b[B');
  await ui.send('\r'); // Remove server
  expect(ui.frame()).toContain('Remove existing from your Pace MCP registry');
  await ui.send('\r'); // Default: Keep server -> returns to actions
  expect(ui.run).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 5; i++) await ui.send('\x1b[B');
  await ui.send('\r'); await ui.send('\x1b[B'); await ui.send('\r'); // Confirm remove
  expect(ui.run.mock.calls[1]?.[0]).toEqual(['remove', 'existing']);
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
  // remote actions (without test): Edit(0), Disable(1), Log in with OAuth(2)
  await ui.send('\r'); await ui.send('\x1b[B'); await ui.send('\x1b[B'); await ui.send('\r');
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
  expect(ui.frame()).toContain('Esc back');
  await ui.send('\x1b');
  await ui.send('\x1b');
  expect(ui.onClose).toHaveBeenCalledOnce();
});
