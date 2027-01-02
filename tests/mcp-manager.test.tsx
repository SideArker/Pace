import React from 'react';
import { PassThrough, Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { Box, render } from 'ink';
import { afterEach, expect, it, vi } from 'vitest';
import { McpManager, defaultMcpManagerService, type McpManagerService } from '../src/components/McpManager.js';
import type { McpAgentInfo } from '../src/components/mcp/model.js';
import { mcpVerificationCacheKey, mcpViewKey, type McpAgentCapabilities, type McpServerView, type McpSessionAttachment } from '../src/core/mcp/index.js';
import { MOUSE_CLICK_WHEEL_ENABLE, FULLSCREEN_MOUSE_DISABLE } from '../src/ui/input/index.js';
import type { AgentName } from '../src/shared/usage.js';

class Output extends Writable {
  isTTY = true;
  columns = 100;
  rows = 35;
  writes: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
    this.writes.push(chunk.toString());
    done();
  }
}

const instances: ReturnType<typeof render>[] = [];
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount();
});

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

function sgrClick(col: number, row: number): string {
  return `\x1b[<0;${col};${row}M\x1b[<0;${col};${row}m`;
}

function sgrWheel(col: number, row: number, down: boolean): string {
  return `\x1b[<${down ? 65 : 64};${col};${row}M`;
}

async function manager(
  servers: McpServerView[] = [],
  width = 100,
  height = 34,
  extra?: Partial<McpManagerService> & {
    sessionId?: string;
    availableAgents?: readonly McpAgentInfo[];
    capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
    sessionMcp?: Partial<Record<AgentName, McpSessionAttachment>>;
  },
) {
  let currentServers = servers;
  const list = vi.fn(async (_project: string, _signal?: AbortSignal, verifications?: ReadonlyMap<string, any>) =>
    currentServers.map(s => {
      const ver = verifications?.get(mcpVerificationCacheKey(s, _project))
        ?? verifications?.get(mcpViewKey(s))
        ?? verifications?.get(s.name)
        ?? (s.verification.status !== 'not_verified' ? s.verification : undefined);
      if (ver && (!ver.fingerprint || ver.fingerprint === s.fingerprint)) return { ...s, verification: ver };
      return { ...s, verification: { status: 'not_verified' as const } };
    }),
  );
  const run = vi.fn<McpManagerService['run']>(async () => 'Saved');
  const test = extra?.test ? vi.fn(extra.test) : undefined;
  const onClose = vi.fn();
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: () => void; ref: () => void; unref: () => void };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};
  const stdout = Object.assign(new Output(), { columns: width, rows: height + 1 });
  const service: McpManagerService = {
    list,
    run,
    ...(extra?.listWithWarnings ? { listWithWarnings: extra.listWithWarnings } : {}),
    ...(extra?.adopt ? { adopt: extra.adopt } : {}),
    ...(extra?.recordDecision ? { recordDecision: extra.recordDecision } : {}),
    ...(extra?.planNativeChange ? { planNativeChange: extra.planNativeChange } : {}),
    ...(extra?.applyNativeChange ? { applyNativeChange: extra.applyNativeChange } : {}),
    ...(test ? { test } : {}),
  };
  const instance = render(
    <McpManager
      project="/project"
      sessionId={extra?.sessionId}
      availableAgents={extra?.availableAgents}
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
  const settle = async () => {
    await new Promise(resolve => setTimeout(resolve, 12));
    await instance.waitUntilRenderFlush();
  };
  await settle();
  return {
    run,
    list,
    test,
    onClose,
    instance,
    setServers(next: McpServerView[]) { currentServers = next; },
    raw: () => stdout.writes.join(''),
    frame: () => stripVTControlCharacters(stdout.writes.join('')),
    async send(input: string) {
      stdout.writes.length = 0;
      stdin.write(input);
      if (input === '\x1b') await new Promise(resolve => setTimeout(resolve, 60));
      await settle();
    },
    async type(text: string) {
      stdout.writes.length = 0;
      stdin.write(text);
      await settle();
    },
  };
}

it('renders the approved split-pane hierarchy, header actions, and omits "Mouse supported"', async () => {
  const ui = await manager([
    view({
      name: 'Argent',
      agents: ['codex', 'agy'],
      transport: { type: 'stdio', command: 'argent', args: ['mcp'] },
      sources: [
        { agent: 'codex', sourcePath: '/home/user/.codex/config.toml' },
        { agent: 'agy', sourcePath: '/home/user/.gemini/config/mcp_config.json' },
      ],
      verification: {
        status: 'verified_independent',
        fingerprint: 'fp-Argent-v1',
        tools: ['search', 'get_resource'],
        toolDetails: [
          {
            name: 'search',
            description: 'Search available resources.',
            inputSchema: {
              type: 'object',
              properties: { query: { type: 'string', description: 'Search text' } },
              required: ['query'],
            },
          },
          { name: 'get_resource', description: 'Read a selected resource.' },
        ],
      },
    }),
    view({
      name: 'Trello',
      scope: 'project',
      agents: ['codex'],
      transport: { type: 'http', url: 'https://mcp.example.com/trello' },
      authStatus: 'oauth_authenticated',
      sources: [{ agent: 'codex', sourcePath: '/home/user/.codex/config.toml' }],
    }),
    view({
      name: 'ElevenLabs',
      agents: ['codex'],
      transport: { type: 'http', url: 'https://mcp.example.com/elevenlabs' },
      authStatus: 'auth_required',
    }),
  ], 100, 30, {
    availableAgents: [
      { agent: 'codex', status: 'ready', installed: true },
      { agent: 'agy', status: 'ready', installed: true },
    ],
    capabilitiesByAgent: { codex: { http: true, sse: false }, agy: { http: true, sse: false } },
  });

  const frame = ui.frame();
  expect(frame).toContain('MCP servers');
  expect(frame).toContain('3 servers · 2 agents');
  expect(frame).toContain('Refresh');
  expect(frame).toContain('[ + Add server ]');
  expect(frame).toContain('Esc Back');
  expect(frame).toContain('/ Search servers');
  expect(frame).toContain('SERVERS');
  expect(frame).toContain('Argent');
  expect(frame).toContain('Codex · AGY');
  expect(frame).toContain('Trello');
  expect(frame).toContain('ElevenLabs');
  expect(frame).toContain('Auth');
  expect(frame).toContain('STDIO · Global');
  expect(frame).toContain('AGENT ACCESS');
  expect(frame).toContain('All agents');
  expect(frame).toContain('[x] Select all');
  expect(frame).toContain('2/2 enabled');
  expect(frame).toContain('[x] Enabled');
  expect(frame).toContain('Available');
  expect(frame).toContain('Connection');
  expect(frame).toContain('argent mcp');
  expect(frame).toContain('Authentication');
  expect(frame).toContain('None');
  expect(frame).toContain('Source');
  expect(frame).toContain('Native configuration (Codex, AGY)');
  expect(frame).toContain('TOOLS (2)');
  expect(frame).toContain('/ Find tool');
  expect(frame).toContain('▸ search');
  expect(frame).toContain('Search available resources.');
  expect(frame).toContain('▸ get_resource');
  expect(frame).toContain('Edit');
  expect(frame).toContain('Remove');
  expect(frame).not.toContain('Mouse supported');
  expect(frame).not.toContain('Ownership');
  expect(frame).not.toContain('Both (native takes precedence)');
  expect(frame).not.toContain('Import all from Codex config');
  expect(frame).not.toContain('Import to Pace');

  // Switch to Trello -> AGY shows [ ] Disabled and — availability; Authentication shows OAuth · connected.
  await ui.send('\x1b[B');
  const trelloFrame = ui.frame();
  expect(trelloFrame).toContain('HTTP · Project');
  expect(trelloFrame).toContain('[ ] Disabled');
  expect(trelloFrame).toContain('—');
  expect(trelloFrame).toContain('OAuth · connected');
  expect(trelloFrame).toContain('Sign in');
  expect(trelloFrame).toContain('Log out');
});

it('supports inline Add/Edit Server form inside the right detail pane with conditional fields, masked secrets, and draft preservation', async () => {
  const ui = await manager([view({ name: 'existing', transport: { type: 'http', url: 'https://old.example.com/mcp' } })], 110, 32, {
    capabilitiesByAgent: { codex: { http: true, sse: false }, agy: { http: true, sse: false } },
  });

  // Open inline Add form via keyboard `a` — server list stays visible on the left!
  await ui.send('a');
  let frame = ui.frame();
  expect(frame).toContain('Add MCP server');
  expect(frame).toContain('SERVERS');
  expect(frame).toContain('existing');
  expect(frame).toContain('Server URL');
  expect(frame).not.toContain('Command');
  expect(frame).toContain('Tab Next field');
  expect(frame).not.toContain('Mouse supported');

  // Draft preservation: type a name, close with Esc, reopen Add and verify draft is intact.
  await ui.type('local-srv');
  await ui.send('\x1b');
  expect(ui.frame()).not.toContain('Add MCP server');
  await ui.send('a');
  expect(ui.frame()).toContain('local-srv');
  expect(ui.frame()).toContain('draft');

  // Switch Transport to STDIO -> shows Command, Arguments, Environment secrets instead of Server URL!
  await ui.send('\t'); // focus Transport
  await ui.send('\x1b[D'); // http -> stdio (wrap left)
  frame = ui.frame();
  expect(frame).toContain('Command');
  expect(frame).toContain('Arguments');
  expect(frame).toContain('ENVIRONMENT SECRETS');
  expect(frame).not.toContain('Server URL');

  await ui.send('\t'); // Command
  await ui.type('/path with spaces/node');
  await ui.send('\t'); // Argument input
  await ui.type('one arg; $(never-run)');
  await ui.send('\r'); // Append literal argument
  await ui.send('\t'); // Scope
  await ui.send(' '); // Global -> Project
  await ui.send('\t'); // Env name
  await ui.type('TEST_TOKEN');
  await ui.send('\t'); // Env value (masked!)
  await ui.type('super-secret-999');
  expect(ui.frame()).not.toContain('super-secret-999');
  await ui.send('\r'); // Add env pair
  expect(ui.frame()).toContain('TEST_TOKEN');
  expect(ui.frame()).not.toContain('super-secret-999');

  // Uncheck AGY so only Codex is selected (first toggle Select all off/on to verify it!).
  await ui.send('\t'); // env_add
  await ui.send('\t'); // agent:all (Select all)
  await ui.send(' '); // uncheck all
  expect(ui.frame()).toContain('[ ] Select all');
  await ui.send(' '); // check all again
  expect(ui.frame()).toContain('[x] Select all');
  await ui.send('\t'); // agent:codex
  await ui.send('\t'); // agent:agy
  await ui.send(' '); // uncheck AGY
  await ui.send('\t'); // Cancel
  await ui.send('\t'); // Save server
  await ui.send('\r');

  expect(ui.run).toHaveBeenCalledWith([
    'add', 'local-srv', '--scope', 'project', '--agent', 'codex', '--env', 'TEST_TOKEN=super-secret-999', '--', '/path with spaces/node', 'one arg; $(never-run)',
  ], '/project', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(ui.frame()).toContain('Saved. Changes apply on the next turn.');
});

it('validates reserved/duplicate names and invalid HTTP/bearer values in the inline form', async () => {
  const ui = await manager([view({ name: 'existing' })], 110, 32);
  await ui.send('a');
  await ui.type('pace_memory');
  // Jump to Save with Shift+Tab
  await ui.send('\x1b[Z');
  await ui.send('\r');
  expect(ui.frame()).toContain('reserved');
  expect(ui.run).not.toHaveBeenCalled();

  await ui.send('\t'); // Back to name
  await ui.send('\x15'); // Ctrl+U clear
  await ui.type('existing');
  await ui.send('\x1b[Z');
  await ui.send('\r');
  expect(ui.frame()).toContain('That server already exists');
  expect(ui.run).not.toHaveBeenCalled();

  await ui.send('\x1b'); // closes form (preserving draft)
  expect(ui.onClose).not.toHaveBeenCalled();
  await ui.send('\x1b'); // closes manager
  expect(ui.onClose).toHaveBeenCalledOnce();
});

it('supports interactive mouse clicks on header, server list, agent toggles, tools, and wheel scrolling', async () => {
  const testFn = vi.fn(async () => ({
    status: 'verified_independent' as const,
    tools: ['search'],
    toolDetails: [
      {
        name: 'search',
        description: 'Search across indexed records.',
        inputSchema: { type: 'object', properties: { q: { type: 'string', description: 'Query text' } }, required: ['q'] },
      },
    ],
  }));
  const ui = await manager([
    view({
      name: 'Argent',
      agents: ['codex', 'agy'],
      transport: { type: 'stdio', command: 'argent', args: ['mcp'] },
      verification: {
        status: 'verified_independent',
        fingerprint: 'fp-Argent-v1',
        tools: ['search', 'read_doc', 'list_docs'],
        toolDetails: [
          {
            name: 'search',
            description: 'Search across indexed records.',
            inputSchema: { type: 'object', properties: { q: { type: 'string', description: 'Query text' } }, required: ['q'] },
          },
          { name: 'read_doc', description: 'Read one document.' },
          { name: 'list_docs', description: 'List available documents.' },
        ],
      },
    }),
    view({ name: 'Trello', agents: ['codex'] }),
  ], 100, 32, {
    test: testFn,
    capabilitiesByAgent: { codex: { http: true, sse: false }, agy: { http: true, sse: false } },
  });

  // Mouse mode enabled on mount (click + wheel).
  expect(ui.raw()).toContain(MOUSE_CLICK_WHEEL_ENABLE);

  // Click AGY toggle row in right pane (row 4=head, 5=meta, 6=gap, 7=AGENT ACCESS, 8=headers, 9=All agents, 10=Codex, 11=AGY).
  await ui.send(sgrClick(45, 11));
  expect(ui.run).toHaveBeenCalledWith(
    ['edit', 'Argent', '--agent', 'codex'],
    '/project',
    expect.any(Object),
  );

  // Click `search` tool row to expand its description + parameters!
  // Rows: 4=name, 5=meta, 6=gap, 7=AGENT ACCESS, 8=hdr, 9=All agents, 10=Codex, 11=AGY, 12=div, 13=Conn, 14=Auth, 15=Src, 16=div, 17=TOOLS, 18=div, 19=search
  await ui.send(sgrClick(45, 19));
  const expandedFrame = ui.frame();
  expect(expandedFrame).toContain('▾ search');
  expect(expandedFrame).toContain('Parameters:');
  expect(expandedFrame).toContain('q* (string)');
  expect(expandedFrame).toContain('Query text');

  // Click Trello in left rail (row 7..8 = Argent, row 9..10 = Trello).
  await ui.send(sgrClick(6, 9));
  expect(ui.frame()).toContain('Trello');

  // Click `+ Add server` in top header row (col ~80, row 1).
  await ui.send(sgrClick(82, 1));
  expect(ui.frame()).toContain('Add MCP server');

  // Click `Refresh` in top header row (cols 65..71, row 1).
  const beforeRefresh = ui.list.mock.calls.length;
  await ui.send(sgrClick(68, 1));
  expect(ui.list.mock.calls.length).toBe(beforeRefresh + 1);

  // Wheel scroll over detail pane does not throw or leak escape sequences into UI.
  await ui.send(sgrWheel(50, 12, true));
  expect(ui.frame()).not.toContain('[<65;');

  // Unmounting disables mouse reporting.
  const prevWrites = ui.raw().length;
  ui.instance.unmount();
  expect(ui.raw().slice(prevWrites)).toContain(FULLSCREEN_MOUSE_DISABLE);
});

it('filters tools with / Find tool, verifies honest session/independent states, invalidates on edit, and supports inline remove confirmation', async () => {
  const testFn = vi.fn(async () => ({
    status: 'verified_independent' as const,
    tools: ['pace_echo', 'list_items'],
    toolDetails: [
      { name: 'pace_echo', description: 'Echo input payload.' },
      { name: 'list_items', description: 'List stored items.' },
    ],
    detail: 'Verified independently (2 tools).',
  }));
  const ui = await manager([
    view({ name: 'existing', transport: { type: 'http', url: 'https://a.example.com/mcp' } }),
    view({ name: 'verified-live', verification: { status: 'verified_in_session', fingerprint: 'fp-verified-live-v1' } }),
    view({ name: 'needs-auth', transport: { type: 'http', url: 'https://b.example.com/mcp' }, authStatus: 'oauth_expired' }),
  ], 120, 32, {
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

  // Focus detail pane and run Test connection via keyboard.
  await ui.send('\r');
  await ui.send('\t'); // All agents -> Codex
  await ui.send('\t'); // Codex -> AGY
  await ui.send('\t'); // AGY -> / Find tool
  await ui.send('\t'); // / Find tool -> Test connection
  await ui.send('\r');
  expect(testFn).toHaveBeenCalledWith('existing', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(ui.frame()).toContain('pace_echo');
  expect(ui.frame()).toContain('list_items');

  // Filter tools with `/`
  await ui.send('/');
  await ui.type('echo');
  await ui.send('\r');
  const filteredFrame = ui.frame();
  expect(filteredFrame).toContain('TOOLS (1/2)');
  expect(filteredFrame).toContain('pace_echo');
  expect(filteredFrame).not.toContain('list_items');

  // Edit URL inline -> invalidates verification & marks session stale!
  ui.setServers([
    view({ name: 'existing', transport: { type: 'http', url: 'https://c.example.com/mcp' }, fingerprint: 'fp-existing-v2' }),
    view({ name: 'verified-live', verification: { status: 'verified_in_session', fingerprint: 'fp-verified-live-v1' } }),
    view({ name: 'needs-auth', transport: { type: 'http', url: 'https://b.example.com/mcp' }, authStatus: 'oauth_expired' }),
  ]);
  await ui.send('e');
  await ui.send('\t'); // transport -> url
  await ui.send('\x15'); // clear old url
  await ui.type('https://c.example.com/mcp');
  await ui.send('\x1b[Z'); // url -> transport
  await ui.send('\x1b[Z'); // transport -> save
  await ui.send('\r');
  expect(ui.run.mock.calls[0]?.[0]).toEqual(['edit', 'existing', '--url', 'https://c.example.com/mcp']);
  expect(ui.frame()).toContain('Stale');

  // Move to verified-live and needs-auth and confirm honest per-agent availability.
  await ui.send('\x1b'); // clear tool filter
  await ui.send('\x1b'); // back to nav
  await ui.send('\x1b[B'); // verified-live
  expect(ui.frame()).toContain('Verified');
  await ui.send('\x1b[B'); // needs-auth
  expect(ui.frame()).toContain('Auth expired');

  // Inline remove confirmation on needs-auth (Keep server is safe default!)
  await ui.send('\r'); // focus detail
  await ui.send('\x1b[A'); // wrap to last action (Remove)
  await ui.send('\r'); // opens inline confirmation
  expect(ui.frame()).toContain('Keep server');
  expect(ui.frame()).toContain('Confirm remove');
  await ui.send('\r'); // safe default: Keep server cancels confirmation
  expect(ui.run).toHaveBeenCalledTimes(1);
  await ui.send('\r'); // Remove is focused again -> open confirmation
  await ui.send('\x1b[B'); // move from Keep server -> Confirm remove
  await ui.send('\r');
  expect(ui.run.mock.calls[1]?.[0]).toEqual(['remove', 'needs-auth']);
});

it('cancels pending OAuth login with Escape and keeps diagnostics on demand with d', async () => {
  const listWithWarnings = vi.fn(async () => ({
    views: [
      view({
        name: 'Figma',
        agents: ['codex'],
        transport: { type: 'http', url: 'https://mcp.figma.com/mcp' },
        authStatus: 'auth_required',
        sources: [
          {
            agent: 'codex',
            sourcePath: '/home/user/.codex/config.toml',
            unsupportedOptions: ['tools.screenshot', 'tools.tap', 'trust'],
          },
        ],
      }),
    ],
    warnings: [
      'Could not parse AGY MCP config /tmp/settings.json: Unexpected token',
      'Could not parse AGY MCP config /tmp/settings.json: Unexpected token',
    ],
  }));
  const ui = await manager([], 110, 30, { listWithWarnings });
  const mainFrame = ui.frame();
  expect(mainFrame).not.toContain('tools.screenshot');
  expect(mainFrame).toContain('Could not parse AGY MCP config');

  // Press `d` to inspect deduplicated diagnostics inline in right pane.
  await ui.send('d');
  const diagFrame = ui.frame();
  expect(diagFrame).toContain('Diagnostics');
  expect(diagFrame).toContain('tools.* (2 entries)');
  expect(diagFrame).toContain('trust');
  expect(diagFrame).toContain('Config errors (1)');
  await ui.send('\x1b'); // back from diagnostics

  // Trigger Sign in and cancel cleanly with Escape.
  ui.run.mockImplementationOnce(async (_args, _project, options) => {
    options?.onOutput?.('Authenticate: https://mcp.figma.com/oauth\n');
    await new Promise<void>((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    return '';
  });
  await ui.send('\t'); // All agents -> Codex
  await ui.send('\t'); // Codex -> AGY
  await ui.send('\t'); // AGY -> / Find tool
  await ui.send('\t'); // / Find tool -> Edit
  await ui.send('\t'); // Edit -> Sign in
  await ui.send('\r');
  expect(ui.run.mock.calls[0]?.[0]).toEqual(['login', 'Figma']);
  expect(ui.frame()).toContain('https://mcp.figma.com/oauth');
  await ui.send('\x1b');
  expect(ui.run.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  expect(ui.frame()).toContain('MCP operation cancelled');
  expect(ui.onClose).not.toHaveBeenCalled();
});

it('shows native servers directly without copy-into-Pace modal spam and requires explicit consent to edit native configs', async () => {
  const { mkdtemp, mkdir, readFile, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { getNativeMcpAdapter, inspectNativeMcpDiscovery, loadMcpRegistry, resolveNativeMcpEntryForTest } = await import('../src/core/mcp/index.js');

  const paceHome = await mkdtemp(join(tmpdir(), 'pace-first-launch-'));
  const codexHome = await mkdtemp(join(tmpdir(), 'pace-first-codex-'));
  const agyHome = await mkdtemp(join(tmpdir(), 'pace-first-agy-'));
  try {
    vi.stubEnv('PACE_HOME', paceHome);
    vi.stubEnv('CODEX_HOME', codexHome);
    vi.stubEnv('GEMINI_HOME', agyHome);
    const originalToml = '[mcp_servers.argent]\ncommand = "/usr/local/bin/argent"\nargs = ["--stdio"]\n\n[mcp_servers.Figma]\nurl = "https://mcp.figma.com/mcp"\nscopes = ["read"]\n';
    await writeFile(join(codexHome, 'config.toml'), originalToml, 'utf8');
    await mkdir(join(agyHome, 'config'), { recursive: true });
    await writeFile(join(agyHome, 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: { argent: { command: '/usr/local/bin/argent', args: ['--stdio'] } } }), 'utf8');

    const ui = await manager([], 100, 30, {
      list: async (proj, _sig, vers, caps) => (await inspectNativeMcpDiscovery({ project: proj, baseDir: paceHome, codexHome, agyHome, verifications: vers, capabilitiesByAgent: caps })).views,
      listWithWarnings: async (proj, _sig, vers, caps) => {
        const inspected = await inspectNativeMcpDiscovery({ project: proj, baseDir: paceHome, codexHome, agyHome, verifications: vers, capabilitiesByAgent: caps });
        return { views: inspected.views, pendingConsent: inspected.pendingConsent, warnings: inspected.warnings };
      },
      planNativeChange: async (agent, request, proj) => {
        const adapter = getNativeMcpAdapter(agent)!;
        const target = request.target ?? await resolveNativeMcpEntryForTest(request.name, { project: proj, codexHome, agyHome, agent });
        return adapter.planChange!({ ...request, target }, { project: proj, codexHome, agyHome });
      },
      applyNativeChange: async (plan, consent) => getNativeMcpAdapter(plan.agent)!.applyChange!(plan, consent),
    });

    // Native servers appear immediately without forcing adoption into Pace.
    await vi.waitFor(() => {
      const frame = ui.frame();
      expect(frame).toContain('argent');
      expect(frame).toContain('Figma');
      expect(frame).not.toContain('Discovered MCP servers');
      expect(frame).not.toContain('Add to Pace');
    });

    // Nothing was copied into Pace's registry.
    expect((await loadMcpRegistry(paceHome)).servers).toHaveLength(0);

    // Toggling argent opens explicit native consent dialog showing affected agent, file, and change; Esc leaves config untouched.
    await ui.send(' ');
    await vi.waitFor(() => {
      const frame = ui.frame();
      const unwrapped = frame.replace(/\s*│\s*$/gm, '').replace(/^\s*│\s?/gm, '').replace(/\n/g, '');
      expect(frame).toContain('Confirm native changes');
      expect(unwrapped).toContain(join(codexHome, 'config.toml'));
      expect(frame).toContain('enabled = false');
      expect(frame).toContain('Restart active Codex sessions');
    });
    await ui.send('\x1b');
    await vi.waitFor(() => expect(ui.frame()).toContain('Cancelled. Native configuration left unchanged.'));
    expect(await readFile(join(codexHome, 'config.toml'), 'utf8')).toBe(originalToml);
  } finally {
    vi.unstubAllEnvs();
    await rm(paceHome, { recursive: true, force: true });
    await rm(codexHome, { recursive: true, force: true });
    await rm(agyHome, { recursive: true, force: true });
  }
});

it('does not trigger repeated disk discovery reads when capabilitiesByAgent gets a new object reference with identical contents', async () => {
  const list = vi.fn(async () => [view({ name: 'argent' })]);
  const run = vi.fn<McpManagerService['run']>(async () => 'Saved');
  const service: McpManagerService = { list, run };
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: () => void; ref: () => void; unref: () => void };
  stdin.isTTY = true; stdin.setRawMode = () => {}; stdin.ref = () => {}; stdin.unref = () => {};
  const stdout = Object.assign(new Output(), { columns: 100, rows: 35 });
  const instance = render(
    <McpManager project="/project" capabilitiesByAgent={{ codex: { http: true, sse: false } }} width={100} height={34} onClose={() => {}} service={service} />,
    { stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false, maxFps: 1000 },
  );
  instances.push(instance);
  await new Promise(r => setTimeout(r, 20));
  await instance.waitUntilRenderFlush();
  expect(list).toHaveBeenCalledTimes(1);

  instance.rerender(
    <McpManager project="/project" capabilitiesByAgent={{ codex: { http: true, sse: false } }} width={100} height={34} onClose={() => {}} service={service} />,
  );
  await new Promise(r => setTimeout(r, 20));
  await instance.waitUntilRenderFlush();
  expect(list).toHaveBeenCalledTimes(1);
});

it.each([40, 60, 80, 140])('keeps MCP controls and inline Add form usable at %i columns without "Mouse supported"', async width => {
  const ui = await manager([view({ name: 'Argent', agents: ['codex', 'agy'] })], width, 20);
  expect(ui.frame()).toContain('Add');
  expect(ui.frame()).not.toContain('Mouse supported');
  await ui.send('a');
  expect(ui.frame()).toContain('Add MCP server');
  expect(ui.frame()).not.toContain('Mouse supported');
  await ui.send('\x1b');
  await ui.send('\x1b');
  expect(ui.onClose).toHaveBeenCalledOnce();
});

it('supports switching transport and unsetting env secrets via executePaceMcpCommand edit', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { executePaceMcpCommand } = await import('../src/integrations/mcp-service.js');
  const { loadMcpCredentials, loadMcpRegistry } = await import('../src/core/mcp/index.js');

  const baseDir = await mkdtemp(join(tmpdir(), 'pace-mcp-edit-'));
  try {
    const added = await executePaceMcpCommand(
      ['add', 'demo', '--env', 'KEEP=1', '--env', 'DROP=2', '--', 'node', 'server.js'],
      '/project',
      { baseDir },
    );
    expect(added.code).toBe(0);

    const unset = await executePaceMcpCommand(
      ['edit', 'demo', '--unset-env', 'DROP'],
      '/project',
      { baseDir },
    );
    expect(unset.code).toBe(0);
    const recAfterUnset = (await loadMcpRegistry(baseDir)).servers[0]!;
    expect(recAfterUnset.transport.type === 'stdio' ? recAfterUnset.transport.envKeys : []).toEqual(['KEEP']);
    const credsAfterUnset = (await loadMcpCredentials(baseDir)).credentials[recAfterUnset.id];
    expect(credsAfterUnset?.envSecrets).toEqual({ KEEP: '1' });

    const switched = await executePaceMcpCommand(
      ['edit', 'demo', '--transport', 'http', '--url', 'https://example.com/mcp'],
      '/project',
      { baseDir },
    );
    expect(switched.code).toBe(0);
    const recAfterSwitch = (await loadMcpRegistry(baseDir)).servers[0]!;
    expect(recAfterSwitch.transport).toEqual({ type: 'http', url: 'https://example.com/mcp' });
    expect((await loadMcpCredentials(baseDir)).credentials[recAfterSwitch.id]).toBeUndefined();
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

it('supports keyboard-only navigation to header Refresh / Add server and Select all toggle in details', async () => {
  const ui = await manager([
    view({ name: 'Argent', agents: ['codex', 'agy'] }),
    view({ name: 'Trello', agents: ['codex'] }),
  ], 100, 30);

  // Up arrow from first server moves focus to header (+ Add server)!
  await ui.send('\x1b[A');
  expect(ui.frame()).toContain('←/→ Switch · Enter Select · ↓ Servers · Esc Back');

  // Left arrow moves to Refresh, Enter triggers list refresh.
  const callsBefore = ui.list.mock.calls.length;
  await ui.send('\x1b[D');
  await ui.send('\r');
  expect(ui.list.mock.calls.length).toBe(callsBefore + 1);

  // Right arrow moves back to [ + Add server ], Enter opens inline form without mouse!
  await ui.send('\x1b[C');
  await ui.send('\r');
  expect(ui.frame()).toContain('Add MCP server');
  await ui.send('\x1b'); // returns to header
  await ui.send('\x1b[B'); // down returns to server list

  // Select all toggle on Argent (both enabled -> disables all)
  await ui.send('\r'); // focus detail (index 0 = All agents)
  await ui.send(' ');
  expect(ui.run.mock.calls[0]?.[0]).toEqual(['disable', 'Argent']);

  // Switch to Trello (partial: Codex only -> Select all enables all agents)
  await ui.send('\x1b'); // back to nav
  await ui.send('\x1b[B'); // Trello
  expect(ui.frame()).toContain('[ ] Select all');
  expect(ui.frame()).toContain('1/2 enabled');
  await ui.send('\r'); // focus detail (index 0 = All agents)
  await ui.send(' ');
  expect(ui.run.mock.calls[1]?.[0]).toEqual(['edit', 'Trello', '--enable', '--all-agents']);

  // Empty server list: Tab focuses header [+ Add server], Enter opens inline Add form immediately.
  const emptyUi = await manager([], 100, 26);
  expect(emptyUi.frame()).toContain('Press a or focus [ + Add server ]');
  await emptyUi.send('\t');
  expect(emptyUi.frame()).toContain('←/→ Switch · Enter Select');
  await emptyUi.send('\r');
  expect(emptyUi.frame()).toContain('Add MCP server');
});

it('keeps distinct edit drafts, selection, and verification caches for conflicting registrations sharing a name', async () => {
  const codexSrv = view({
    id: undefined,
    registrationKey: 'native:shared#codex1',
    name: 'shared',
    ownership: 'native',
    transport: { type: 'http', url: 'https://codex.example/mcp' },
    fingerprint: 'fp-shared-codex',
    effectiveAgents: {
      codex: { configured: 'enabled', activeNatively: true, sourceKind: 'user', sourcePath: '/codex/config.toml', canEnableDisable: true, canEdit: true, canRemove: true },
    },
    sources: [{ agent: 'codex', sourcePath: '/codex/config.toml', sourceKind: 'user' }],
  });
  const agySrv = view({
    id: undefined,
    registrationKey: 'native:shared#agy2',
    name: 'shared',
    ownership: 'native',
    transport: { type: 'http', url: 'https://agy.example/mcp' },
    fingerprint: 'fp-shared-agy',
    effectiveAgents: {
      agy: { configured: 'enabled', activeNatively: true, sourceKind: 'user', sourcePath: '/agy/mcp_config.json', canEnableDisable: true, canEdit: true, canRemove: true },
    },
    sources: [{ agent: 'agy', sourcePath: '/agy/mcp_config.json', sourceKind: 'user' }],
  });
  const testFn = vi.fn(async (_name: string, opts?: { target?: { registrationKey?: string; agent?: string; sourcePath?: string; project?: string } }) => ({
    status: 'verified_independent' as const,
    tools: [opts?.target?.agent === 'agy' ? 'agy_tool' : 'codex_tool'],
    toolDetails: [{ name: opts?.target?.agent === 'agy' ? 'agy_tool' : 'codex_tool', description: 'Scoped tool' }],
    detail: 'OK',
    source: 'live' as const,
  }));
  const ui = await manager([codexSrv, agySrv], 100, 30, { test: testFn });

  // Move to the second conflicting `shared` (AGY) and test it.
  await ui.send('\x1b[B'); // second row (AGY)
  await ui.send('\r'); // focus detail
  await ui.send('\x1b[B'); // agent_all
  await ui.send('\x1b[B'); // agy
  await ui.send('\x1b[B'); // tool_search
  await ui.send('\x1b[B'); // Test connection
  await ui.send('\r');
  await vi.waitFor(() => expect(testFn).toHaveBeenCalledTimes(1));
  expect(testFn.mock.calls[0]?.[1]).toMatchObject({
    project: '/project',
    target: {
      registrationKey: 'native:shared#agy2',
      agent: 'agy',
      sourcePath: '/agy/mcp_config.json',
      project: '/project',
    },
  });
  await vi.waitFor(() => expect(ui.frame()).toContain('agy_tool'));

  // Switching back to the first `shared` (Codex) must NOT show AGY's cached verification!
  await ui.send('\x1b[D'); // back to nav
  await ui.send('\x1b[A'); // first row (Codex)
  expect(ui.frame()).toContain('https://codex.example/mcp');
  expect(ui.frame()).not.toContain('agy_tool');
});

it('handles keyboard and mouse input in McpConsentDialog when mounted over composer FocusProvider (AppView startup deadlock regression)', async () => {
  const { FocusProvider, useScopedInput } = await import('../src/ui/input/index.js');
  const { estimateMcpConsentDialogHeight, McpConsentDialog } = await import('../src/components/McpConsentDialog.js');

  const onAdopt = vi.fn();
  const onKeepNative = vi.fn();
  const onLater = vi.fn();
  const onGlobalInterrupt = vi.fn();

  function GlobalProbe() {
    useScopedInput((input, key) => {
      if (key.ctrl && input.toLowerCase() === 'c') {
        onGlobalInterrupt();
        return true;
      }
      return false;
    }, { scope: 'global', priority: 50 });
    return null;
  }

  const candidate = {
    key: 'figma#abc',
    name: 'Figma',
    kind: 'expanded_agents' as const,
    enabled: true,
    scope: 'global' as const,
    agents: ['agy' as const, 'codex' as const],
    newAgents: ['codex' as const],
    transport: { type: 'http' as const, url: 'https://mcp.figma.com/mcp' },
    fingerprint: 'fp-figma',
    sources: [],
  };

  const width = 100;
  const height = 28;
  const dialogWidth = Math.min(Math.max(44, width - 4), 76);
  const dialogHeight = estimateMcpConsentDialogHeight(1, dialogWidth);
  const originCol = Math.max(1, Math.floor((width - dialogWidth) / 2) + 1);
  const originRow = Math.max(1, Math.floor((height - dialogHeight) / 2) + 1);

  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: () => void; ref: () => void; unref: () => void };
  stdin.isTTY = true; stdin.setRawMode = () => {}; stdin.ref = () => {}; stdin.unref = () => {};
  const stdout = Object.assign(new Output(), { columns: width, rows: height + 1 });

  const instance = render(
    <FocusProvider initialRegion="composer">
      <GlobalProbe />
      <Box width={width} height={height} alignItems="center" justifyContent="center">
        <McpConsentDialog
          candidates={[candidate]}
          width={dialogWidth}
          originCol={originCol}
          originRow={originRow}
          onAdopt={onAdopt}
          onKeepNative={onKeepNative}
          onLater={onLater}
        />
      </Box>
    </FocusProvider>,
    { stdin, stdout, stderr: new PassThrough(), interactive: true, exitOnCtrlC: false, patchConsole: false, alternateScreen: false, maxFps: 1000 },
  );
  instances.push(instance);
  const settle = async () => { await new Promise(r => setTimeout(r, 15)); await instance.waitUntilRenderFlush(); };
  await settle();

  // Esc must dismiss immediately instead of being dropped by FocusProvider.
  stdin.write('\x1b');
  await new Promise(r => setTimeout(r, 60));
  await settle();
  expect(onLater).toHaveBeenCalledTimes(1);

  // Ctrl+C must still reach global interrupt handler.
  stdin.write('\x03');
  await settle();
  expect(onGlobalInterrupt).toHaveBeenCalledTimes(1);

  // ↓ moves to "Add selected to Pace", Enter confirms adoption.
  stdin.write('\x1b[B');
  await settle();
  stdin.write('\r');
  await settle();
  expect(onAdopt).toHaveBeenCalledWith([candidate], []);

  // Mouse click on "Not now" row triggers onLater directly.
  const notNowRow = originRow + 4 + 1 + 1 + 2;
  stdin.write(sgrClick(originCol + 6, notNowRow));
  await settle();
  expect(onLater).toHaveBeenCalledTimes(2);
});


it.each([false, true])('uses live native edit and consent, clearing inherited credentials unless explicitly re-entered (reuse=%s)', async reuse => {
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { inspectNativeMcpDiscovery, adoptDiscoveredMcpCandidates } = await import('../src/core/mcp/index.js');
  const home = await mkdtemp(join(tmpdir(), 'pace-manager-workflow-'));
  try {
    vi.stubEnv('PACE_HOME', home);
    vi.stubEnv('CODEX_HOME', home);
    vi.stubEnv('GEMINI_HOME', join(home, 'missing'));
    const path = join(home, 'config.toml');
    const initial = '[mcp_servers.demo]\nurl = "https://old.example/mcp"\nbearer_token_env_var = "OLD_TOKEN"\nhttp_headers = { Authorization = "secret" }\nenv_http_headers = { XToken = "OLD_TOKEN" }\nenv_vars = ["OLD_TOKEN"]\nenv = { KEY = "secret" }\n';
    await writeFile(path, initial);
    const scan = await inspectNativeMcpDiscovery({ project: '/project' });
    await adoptDiscoveredMcpCandidates(scan.pendingConsent);
    // Native config changes after adoption: the edit form must show the live endpoint.
    const live = initial.replace('old.example', 'live.example');
    await writeFile(path, live);
    const listWithWarnings = vi.fn(async () => {
      const scan = await inspectNativeMcpDiscovery({ project: '/project' });
      return { views: scan.views, warnings: scan.warnings };
    });
    const ui = await manager([], 120, 45, {
      availableAgents: [{ agent: 'codex' }], listWithWarnings,
      planNativeChange: defaultMcpManagerService.planNativeChange,
      applyNativeChange: defaultMcpManagerService.applyNativeChange,
    });
    await vi.waitFor(() => expect(ui.frame()).toContain('live.example'));
    await ui.send('\r');
    await ui.send('e');
    await vi.waitFor(() => expect(ui.frame()).toContain('live.example'));
    await ui.send('\t'); // transport -> URL
    await ui.send('\x15'); // clear URL
    await ui.type('https://new.example/mcp');
    expect(ui.frame()).toContain('credentials cleared');
    // Explicit reuse requires selecting bearer auth and re-entering the cleared reference.
    if (reuse) {
      await ui.send('\t'); await ui.send('\t'); // URL -> scope -> auth
      await ui.send(' '); await ui.send('\t'); // none -> bearer -> reference
      await ui.type('OLD_TOKEN');
      for (let i = 0; i < 4; i++) await ui.send('\t'); // all, codex, cancel, save
    } else {
      for (let i = 0; i < 6; i++) await ui.send('\t');
    }
    await ui.send('\r');
    await vi.waitFor(() => expect(ui.frame()).toContain('Confirm native change'));
    if (reuse) expect(ui.frame()).toMatch(/explicit[\s│]*credential reuse/);
    else expect(ui.frame()).not.toContain('Bind bearer_token_env_var');
    expect(await readFile(path, 'utf8')).toBe(live);
    await ui.send('\x1b[B');
    await ui.send('\r');
    await vi.waitFor(async () => expect(await readFile(path, 'utf8')).toContain('new.example'));
    const after = await readFile(path, 'utf8');
    for (const key of ['http_headers', 'env_http_headers', 'env_vars', 'KEY']) expect(after).not.toContain(key);
    if (reuse) expect(after).toContain('bearer_token_env_var = \"OLD_TOKEN\"');
    else expect(after).not.toContain('bearer_token_env_var');
    expect(ui.run).not.toHaveBeenCalled();

    const latest = (await listWithWarnings()).views.find(v => v.name === 'demo')!;
    const eff = latest.effectiveAgents!.codex!;
    const request = { kind: 'disable' as const, name: latest.name, targetRef: { agent: 'codex' as const,
      sourcePath: eff.sourcePath!, sourceKind: eff.sourceKind, registrationKey: eff.registrationKey } };
    await expect(defaultMcpManagerService.planNativeChange!('codex', {
      ...request, targetRef: { ...request.targetRef, registrationKey: mcpViewKey(latest) },
    }, '/project')).rejects.toThrow('exact native registration');
    const plan = await defaultMcpManagerService.planNativeChange!('codex', request, '/project');
    await ui.send('e');
    const readsBeforeChange = listWithWarnings.mock.calls.length;
    await writeFile(path, after.replace('new.example', 'replacement.example'));
    await vi.waitFor(async () => {
      expect(listWithWarnings.mock.calls.length).toBeGreaterThan(readsBeforeChange);
      const refreshed = await listWithWarnings.mock.results.at(-1)!.value;
      expect(JSON.stringify(refreshed.views.find(v => v.name === 'demo')?.transport)).toContain('replacement.example');
    });
    // transport -> URL -> scope -> auth -> optional bearer -> all -> codex -> cancel -> save
    for (let i = 0; i < (reuse ? 8 : 7); i++) await ui.send('\t');
    await ui.send('\r');
    await vi.waitFor(() => expect(ui.frame()).toContain('Native registration changed while editing'));

    await expect(defaultMcpManagerService.applyNativeChange!(plan, { approved: true })).rejects.toThrow();
    await expect(defaultMcpManagerService.planNativeChange!('codex', request, '/project')).rejects.toThrow('no longer exists');
    expect(await readFile(path, 'utf8')).toContain('replacement.example');
  } finally { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); }
});


it('renders partial native removal consistently with session attachment and keeps standalone servers usable', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { inspectNativeMcpDiscovery, adoptDiscoveredMcpCandidates, addMcpServer } = await import('../src/core/mcp/index.js');
  const home = await mkdtemp(join(tmpdir(), 'pace-removed-ui-'));
  try {
    vi.stubEnv('PACE_HOME', home); vi.stubEnv('CODEX_HOME', home); vi.stubEnv('GEMINI_HOME', home);
    await writeFile(join(home, 'config.toml'), '[mcp_servers.dual]\ncommand = "node"\nargs = []\n');
    await mkdir(join(home, 'config'));
    await writeFile(join(home, 'config/mcp_config.json'), JSON.stringify({ mcpServers: { dual: { command: 'node', args: [] } } }));
    await adoptDiscoveredMcpCandidates((await inspectNativeMcpDiscovery()).pendingConsent);
    await addMcpServer({ name: 'standalone', transport: { type: 'stdio', command: 'node', args: [] } });
    await writeFile(join(home, 'config.toml'), '');
    const scan = await inspectNativeMcpDiscovery();
    const dual = scan.views.find(v => v.name === 'dual')!;
    expect(dual.effectiveAgents?.codex?.configured).toBe('removed');
    const { isAgentEnabledForServer, agentAvailability } = await import('../src/components/mcp/model.js');
    expect(isAgentEnabledForServer(dual, 'codex')).toBe(false);
    expect(agentAvailability(dual, 'codex', undefined, undefined).label).toBe('Removed');
    expect(isAgentEnabledForServer(dual, 'agy')).toBe(true);
    const { buildSessionMcpServers } = await import('../src/integrations/mcp-service.js');
    const session = await buildSessionMcpServers({ agent: 'codex', project: '/project' });
    expect(session.servers.map(s => s.name)).not.toContain('dual');
    expect(session.servers.map(s => s.name)).toContain('standalone');
    const plan = vi.fn(defaultMcpManagerService.planNativeChange!);
    const ui = await manager([dual, ...scan.views.filter(v => v.name !== 'dual')], 100, 34, {
      availableAgents: [{ agent: 'codex' }, { agent: 'agy' }], planNativeChange: plan,
      applyNativeChange: defaultMcpManagerService.applyNativeChange,
    });
    expect(ui.frame()).toMatch(/Codex\s+Removed\s+Removed/);
    await ui.send(' '); // Select all targets only the surviving AGY registration.
    await vi.waitFor(() => expect(plan).toHaveBeenCalledOnce());
    expect(plan.mock.calls[0]![0]).toBe('agy');
    expect(ui.run).not.toHaveBeenCalled();
    await ui.send('\x1b');
    expect(await import('node:fs/promises').then(fs => fs.readFile(join(home, 'config.toml'), 'utf8'))).toBe('');
  } finally { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); }
});


it('tests the selected both-owned native registration through the manager instead of its outdated Pace copy', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { inspectNativeMcpDiscovery, adoptDiscoveredMcpCandidates } = await import('../src/core/mcp/index.js');
  const { testMcpServer } = await import('../src/integrations/mcp-service.js');
  const home = await mkdtemp(join(tmpdir(), 'pace-both-test-'));
  try {
    vi.stubEnv('PACE_HOME', home); vi.stubEnv('CODEX_HOME', home); vi.stubEnv('GEMINI_HOME', join(home, 'missing'));
    await writeFile(join(home, 'config.toml'), '[mcp_servers.demo]\nurl = "https://old.example/mcp"\n');
    await adoptDiscoveredMcpCandidates((await inspectNativeMcpDiscovery()).pendingConsent);
    await writeFile(join(home, 'config.toml'), '[mcp_servers.demo]\nurl = "https://live.example/mcp"\n');
    const item = (await inspectNativeMcpDiscovery()).views.find(v => v.name === 'demo')!;
    expect(item.ownership).toBe('both');
    const test = vi.fn<McpManagerService['test']>(async (name, options) => {
      expect(options?.target?.id).toBeUndefined();
      expect(options?.target?.registrationKey).toBe(item.effectiveAgents!.codex!.registrationKey);
      expect(options?.target?.registrationKey).toMatch(/^native:/);
      return testMcpServer(name, { ...options, client: { connect: vi.fn(async () => {}), close: vi.fn(async () => {}), listTools: async () => ({ tools: [{ name: 'live_tool' }] }) } });
    });
    const ui = await manager([item], 100, 34, { availableAgents: [{ agent: 'codex' }], test });
    await ui.send('\r');
    for (let i = 0; i < 3; i++) await ui.send('\x1b[B');
    await ui.send('\r');
    await vi.waitFor(() => expect(test).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(ui.frame()).toContain('Discovered 1 tool'));
  } finally { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); }
});
