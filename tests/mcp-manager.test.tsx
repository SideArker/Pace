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
  expect(ui.frame()).toContain('No MCP servers configured');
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
  expect(ui.frame()).toContain('Agents: Codex');
  expect(ui.frame()).toContain('TEST_TOKEN');
  expect(ui.frame()).not.toContain('private-value-999');
  expect(ui.run).not.toHaveBeenCalled();
  await ui.send('\r');
  expect(ui.run).toHaveBeenCalledWith([
    'add', 'local-server', '--scope', 'project', '--agent', 'codex', '--env', 'TEST_TOKEN=private-value-999', '--', '/path with spaces/node', 'one argument with spaces; $(never-run)',
  ], '/project', expect.objectContaining({ signal: expect.any(AbortSignal), onOutput: expect.any(Function) }));
  expect(ui.frame()).toContain('Changes apply on the next turn');
  expect(ui.list).toHaveBeenCalledTimes(2);
});

it('adds an HTTP server and validates the bearer environment variable before review', async () => {
  const ui = await manager([], 100, 34, {
    capabilitiesByAgent: { codex: { http: true, sse: false }, agy: { http: true, sse: false } },
  });
  expect(ui.frame()).toContain('0 servers');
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
  expect(ui.frame()).toContain('attached to session (tools unverified)');
  expect(ui.frame()).not.toContain('existing · http · enabled · pace/global · available in session');
  // Test existing -> verified independently alongside session attachment
  await ui.send('\r'); // Open actions for existing
  await ui.send('\r'); // Test connection (index 0)
  expect(testFn).toHaveBeenCalledWith('existing', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(ui.frame()).toContain('verified independently (1 tool)');

  // Verify verified-live and needs-auth statuses show when selected in server-first detail pane
  await ui.send('\x1b[B');
  expect(ui.frame()).toContain('verified available in session');
  await ui.send('\x1b[B');
  expect(ui.frame()).toContain('auth required (expired)');
  await ui.send('\x1b[A');
  await ui.send('\x1b[A');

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
  expect(ui.frame()).toContain('session stale (config changed)');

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
  expect(otherSessionUi.frame()).toContain('configured (not verified)');
  expect(otherSessionUi.frame()).not.toContain('attached');

  // Confirm removal requires explicit confirmation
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

it('shows one unified server-centric list with no manual import UI, exposes source in details, shares via agent scope, and cancels OAuth', async () => {
  const ui = await manager([
    view({
      name: 'argent',
      agents: ['codex', 'agy'],
      sources: [
        { agent: 'codex', sourcePath: '/home/user/.codex/config.toml' },
        { agent: 'agy', sourcePath: '/home/user/.gemini/config/mcp_config.json' },
      ],
    }),
    view({
      name: 'Figma',
      agents: ['codex'],
      transport: { type: 'http', url: 'https://mcp.figma.com/mcp' },
      authStatus: 'auth_required',
      sources: [{ agent: 'codex', sourcePath: '/home/user/.codex/config.toml' }],
    }),
    view({
      name: 'GitHub',
      enabled: false,
      agents: ['codex'],
      transport: { type: 'http', url: 'https://api.githubcopilot.com/mcp' },
      sources: [{ agent: 'codex', sourcePath: '/home/user/.codex/config.toml' }],
    }),
  ]);
  const initialFrame = ui.frame();
  // Unified list matches clean server-centric presentation with zero manual import UI.
  expect(initialFrame).toContain('argent');
  expect(initialFrame).toContain('Enabled');
  expect(initialFrame).toContain('Figma');
  expect(initialFrame).toContain('Auth required');
  expect(initialFrame).toContain('GitHub');
  expect(initialFrame).toContain('Disabled');
  expect(initialFrame).toContain('+ Add server');
  expect(initialFrame).toContain('Refresh');
  expect(initialFrame).not.toContain('Import all from Codex config');
  expect(initialFrame).not.toContain('Import to Pace');
  expect(initialFrame).not.toContain('Discovered (native)');
  expect(initialFrame).not.toContain('Pace registry');
  expect(initialFrame).not.toContain('discovered · Codex');
  // Discovered servers are NOT falsely shown as connected.
  expect(initialFrame).not.toContain('Connected');
  expect(initialFrame).toContain('configured (not verified)');
  // Source appears as secondary detail for the selected server.
  expect(initialFrame).toContain('Codex (config.toml)');
  expect(initialFrame).toContain('AGY (mcp_config.json)');

  // Cancel pending OAuth login on Figma cleanly with Escape.
  ui.run.mockImplementationOnce(async (_args, _project, options) => {
    options?.onOutput?.('Authenticate: https://mcp.figma.com/oauth\n');
    await new Promise<void>((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    return '';
  });
  // Move to Figma -> actions (without test): Edit(0), Disable(1), Log in with OAuth(2)
  await ui.send('\x1b[B'); await ui.send('\r'); await ui.send('\x1b[B'); await ui.send('\x1b[B'); await ui.send('\r');
  expect(ui.run.mock.calls[0]?.[0]).toEqual(['login', 'Figma']);
  expect(ui.frame()).toContain('https://mcp.figma.com/oauth');
  await ui.send('\x1b');
  expect(ui.run.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  expect(ui.frame()).toContain('MCP operation cancelled');
  expect(ui.onClose).not.toHaveBeenCalled();

  // Sharing a discovered server with additional compatible agents uses existing Edit -> Change agents control.
  ui.run.mockResolvedValueOnce('Updated');
  await ui.send('\r'); // Actions for Figma
  await ui.send('\r'); // Edit server (index 0)
  await ui.send('\x1b[B'); await ui.send('\x1b[B'); await ui.send('\x1b[B'); await ui.send('\r'); // Change agents (index 3)
  await ui.send('\r'); // All compatible agents (index 0)
  expect(ui.run.mock.calls[1]?.[0]).toEqual(['edit', 'Figma', '--all-agents']);
});

it('does not trigger repeated disk discovery reads when capabilitiesByAgent gets a new object reference with identical contents', async () => {
  const list = vi.fn(async () => [view({ name: 'argent' })]);
  const run = vi.fn<McpManagerService['run']>(async () => 'Saved');
  const service: McpManagerService = { list, run };
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: () => void; ref: () => void; unref: () => void };
  stdin.isTTY = true; stdin.setRawMode = () => {}; stdin.ref = () => {}; stdin.unref = () => {};
  const stdout = Object.assign(new Output(), { columns: 100, rows: 35 });
  const instance = render(
    <McpManager
      project="/project"
      capabilitiesByAgent={{ codex: { http: true, sse: false } }}
      width={100}
      height={34}
      onClose={() => {}}
      service={service}
    />,
    { stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false, maxFps: 1000 },
  );
  instances.push(instance);
  await new Promise(r => setTimeout(r, 20));
  await instance.waitUntilRenderFlush();
  expect(list).toHaveBeenCalledTimes(1);

  instance.rerender(
    <McpManager
      project="/project"
      capabilitiesByAgent={{ codex: { http: true, sse: false } }}
      width={100}
      height={34}
      onClose={() => {}}
      service={service}
    />,
  );
  await new Promise(r => setTimeout(r, 20));
  await instance.waitUntilRenderFlush();
  expect(list).toHaveBeenCalledTimes(1);
});

it('keeps non-blocking native option diagnostics off the main list and opens deduplicated technical details on demand', async () => {
  const listWithWarnings = vi.fn(async () => ({
    views: [
      view({
        name: 'argent',
        agents: ['codex', 'agy'],
        sources: [
          {
            agent: 'codex',
            sourcePath: '/home/user/.codex/config.toml',
            unsupportedOptions: ['tools.screenshot', 'tools.tap', 'tools.boot'],
          },
          {
            agent: 'agy',
            sourcePath: '/home/user/.gemini/settings.json',
            unsupportedOptions: ['trust'],
          },
        ],
      }),
    ],
    warnings: [
      'Could not parse AGY MCP config /tmp/settings.json: Unexpected token',
      'Could not parse AGY MCP config /tmp/settings.json: Unexpected token',
    ],
  }));
  const list = vi.fn(async () => []);
  const run = vi.fn<McpManagerService['run']>(async () => 'Saved');
  const service: McpManagerService = { list, listWithWarnings, run };
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: () => void; ref: () => void; unref: () => void };
  stdin.isTTY = true; stdin.setRawMode = () => {}; stdin.ref = () => {}; stdin.unref = () => {};
  const stdout = Object.assign(new Output(), { columns: 100, rows: 30 });
  const instance = render(
    <McpManager project="/project" width={100} height={29} onClose={() => {}} service={service} />,
    { stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false, maxFps: 1000 },
  );
  instances.push(instance);
  await vi.waitFor(() => expect(stdout.writes.join('')).toContain('Native option details available'));
  const mainFrame = stdout.writes.join('');
  // Main view does NOT dump raw tools.* or trust lists.
  expect(mainFrame).not.toContain('tools.screenshot');
  expect(mainFrame).not.toContain('Unsupported native options');
  expect(mainFrame).toContain('Could not parse AGY MCP config');

  // Press `d` to inspect compacted, source-scoped technical details on demand.
  stdout.writes.length = 0;
  stdin.write('d');
  await vi.waitFor(() => expect(stdout.writes.join('')).toContain('Technical details'));
  const detailFrame = stdout.writes.join('');
  expect(detailFrame).toContain('tools.* (3 entries)');
  expect(detailFrame).toContain('trust');
  expect(detailFrame).toContain('Security-relevant options');
  expect(detailFrame).toContain('Config errors (1)');
  expect(listWithWarnings).toHaveBeenCalledTimes(1);

  // Esc returns cleanly to the manager list.
  stdout.writes.length = 0;
  stdin.write('\x1b');
  await vi.waitFor(() => expect(stdout.writes.join('')).toContain('argent'));
});

it('shows read-only discovery consent dialog on first /mcp visit, remembers selection, and keeps declined entries native-only', async () => {
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { adoptDiscoveredMcpCandidates, inspectNativeMcpDiscovery, loadMcpRegistry, recordMcpDiscoveryDecisions } = await import('../src/core/mcp/index.js');

  const paceHome = await mkdtemp(join(tmpdir(), 'pace-first-launch-'));
  const codexHome = await mkdtemp(join(tmpdir(), 'pace-first-codex-'));
  const agyHome = await mkdtemp(join(tmpdir(), 'pace-first-agy-'));
  try {
    vi.stubEnv('PACE_HOME', paceHome);
    vi.stubEnv('CODEX_HOME', codexHome);
    vi.stubEnv('GEMINI_HOME', agyHome);
    await writeFile(join(codexHome, 'config.toml'), '[mcp_servers.argent]\ncommand = "/usr/local/bin/argent"\nargs = ["--stdio"]\n\n[mcp_servers.Figma]\nurl = "https://mcp.figma.com/mcp"\nscopes = ["read"]\n', 'utf8');
    await mkdir(join(agyHome, 'config'), { recursive: true });
    await writeFile(join(agyHome, 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: { argent: { command: '/usr/local/bin/argent', args: ['--stdio'] } } }), 'utf8');

    // Read-only discovery finds both servers without mutating Pace's empty registry.
    const startup = await inspectNativeMcpDiscovery({ baseDir: paceHome, codexHome, agyHome });
    expect(startup.pendingConsent.map(c => c.name).sort()).toEqual(['Figma', 'argent']);
    expect((await loadMcpRegistry(paceHome)).servers).toEqual([]);

    const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: () => void; ref: () => void; unref: () => void };
    stdin.isTTY = true; stdin.setRawMode = () => {}; stdin.ref = () => {}; stdin.unref = () => {};
    const stdout = Object.assign(new Output(), { columns: 100, rows: 30 });
    const instance = render(
      <McpManager
        project="/project"
        width={100}
        height={29}
        onClose={() => {}}
        service={{
          list: async (proj, _sig, vers, caps) => (await inspectNativeMcpDiscovery({ project: proj, baseDir: paceHome, codexHome, agyHome, verifications: vers, capabilitiesByAgent: caps })).views,
          listWithWarnings: async (proj, _sig, vers, caps) => {
            const inspected = await inspectNativeMcpDiscovery({ project: proj, baseDir: paceHome, codexHome, agyHome, verifications: vers, capabilitiesByAgent: caps });
            return { views: inspected.views, pendingConsent: inspected.pendingConsent, warnings: inspected.warnings };
          },
          adopt: candidates => adoptDiscoveredMcpCandidates(candidates, paceHome),
          recordDecision: (candidates, decision) => recordMcpDiscoveryDecisions(candidates, decision, paceHome),
          run: async () => '',
        }}
      />,
      { stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false, maxFps: 1000 },
    );
    instances.push(instance);
    await vi.waitFor(() => {
      const frame = stdout.writes.join('');
      expect(frame).toContain('Discovered MCP servers');
      expect(frame).toContain('Add selected to Pace');
      expect(frame).toContain('Keep native configuration only');
      expect(frame).toContain('Not now');
    });

    // Uncheck the first candidate (Figma or argent), move to "Add selected to Pace", and confirm!
    const dialogFrame = stdout.writes.join('');
    const firstIsArgent = dialogFrame.indexOf('argent') < dialogFrame.indexOf('Figma');
    stdout.writes.length = 0;
    stdin.write('\x1b[B'); // move to second server
    await instance.waitUntilRenderFlush();
    stdin.write(' '); // uncheck second server
    await instance.waitUntilRenderFlush();
    stdin.write('\x1b[B'); // move to "Add selected to Pace"
    await instance.waitUntilRenderFlush();
    stdin.write('\r'); // confirm adoption
    await vi.waitFor(() => {
      const frame = stdout.writes.join('');
      expect(frame).toContain('MCP servers');
      expect(frame).toContain('Native-only');
    });
    const saved = (await loadMcpRegistry(paceHome)).servers;
    expect(saved.map(s => s.name)).toEqual([firstIsArgent ? 'argent' : 'Figma']);
    const afterFrame = stdout.writes.join('');
    expect(afterFrame).toContain('Ownership');
    expect(afterFrame).not.toContain('Import all from Codex config');
    expect(afterFrame).not.toContain('Import to Pace');
  } finally {
    vi.unstubAllEnvs();
    await rm(paceHome, { recursive: true, force: true });
    await rm(codexHome, { recursive: true, force: true });
    await rm(agyHome, { recursive: true, force: true });
  }
});

it('distinguishes Pace-managed, Native-only, Both (native precedence), disabled Pace copy, and unsupported transport', async () => {
  const ui = await manager([
    view({ name: 'both-off', enabled: false, ownership: 'both', nativePrecedence: ['codex'] }),
    view({
      name: 'sse-only',
      ownership: 'pace',
      transport: { type: 'sse', url: 'https://sse.example.com/events' },
      compatibility: {
        codex: { status: 'unsupported', supported: false, reason: 'Agent does not advertise ACP SSE MCP support' },
        agy: { status: 'unsupported', supported: false, reason: 'Agent does not advertise ACP SSE MCP support' },
      },
    }),
    view({ name: 'native-only', ownership: 'native', agents: ['codex'] }),
  ]);
  const first = ui.frame();
  expect(first).toContain('Both (native takes precedence)');
  expect(first).toContain('disabled (Pace copy only; native active)');
  expect(first).toContain('Unsupported');
  expect(first).toContain('Native-only');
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
