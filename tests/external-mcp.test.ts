import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import {
  addMcpServer,
  mcpRegistryPath,
} from '../src/core/mcp/index.js';
import {
  buildSessionMcpServers,
  executePaceMcpCommand,
  listAllMcpViews,
  loginMcpServer,
  testMcpServer,
} from '../src/integrations/mcp-service.js';
import { AcpRunner } from '../src/integrations/acp-runner.js';

const execute = promisify(execFile);
const tempDirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const paceHome = await mkdtemp(join(tmpdir(), 'pace-external-mcp-'));
  const codexHome = await mkdtemp(join(tmpdir(), 'pace-codex-mig-'));
  const agyHome = await mkdtemp(join(tmpdir(), 'pace-agy-disc-'));
  tempDirs.push(paceHome, codexHome, agyHome);
  vi.stubEnv('PACE_HOME', paceHome);
  vi.stubEnv('CODEX_HOME', codexHome);
  vi.stubEnv('GEMINI_HOME', agyHome);
  const pace = async (...args: string[]) => execute(process.execPath, [resolve('dist/entrypoints/cli.js'), 'mcp', ...args], {
    env: { ...process.env, PACE_HOME: paceHome, CODEX_HOME: codexHome, GEMINI_HOME: agyHome },
    timeout: 20_000,
  });
  return { paceHome, codexHome, agyHome, pace };
}

it('serves Pace-owned MCP help, validation errors, secret redaction, and exit codes without calling native codex mcp', async () => {
  const { paceHome, codexHome } = await fixture();
  const help = await executePaceMcpCommand(['--help'], process.cwd(), { baseDir: paceHome, codexHome });
  expect(help.code).toBe(0);
  expect(help.stdout).toContain('Manage external MCP servers');
  const addHelp = await executePaceMcpCommand(['add', '--help'], process.cwd(), { baseDir: paceHome, codexHome });
  expect(addHelp.code).toBe(0);
  expect(addHelp.stdout).toContain('--bearer-token-env-var');
  const badCmd = await executePaceMcpCommand(['not-a-command'], process.cwd(), { baseDir: paceHome, codexHome });
  expect(badCmd.code).toBe(2);
  expect(badCmd.stderr).toContain('unrecognized subcommand');
  const missing = await executePaceMcpCommand(['get', 'missing'], process.cwd(), { baseDir: paceHome, codexHome });
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain('missing');

  // Secrets passed on CLI must be redacted if command fails.
  const badSecretCmd = await executePaceMcpCommand(['add', 'bad', '--env', 'SECRET=super-secret-cli-val', '--unknown-flag'], process.cwd(), { baseDir: paceHome, codexHome });
  expect(badSecretCmd.code).toBe(1);
  expect(badSecretCmd.stderr).not.toContain('super-secret-cli-val');
});

it('manages stdio and HTTP servers in Pace registry with literal arguments, masked secrets, edit, and automatic native discovery', async () => {
  const { paceHome, codexHome, agyHome } = await fixture();
  const literal = 'space and "quotes" $(echo never-run); $HOME';
  const addLocal = await executePaceMcpCommand(
    ['add', 'local-test', '--env', 'PACE_MCP_TEST_VALUE=test-value', '--', process.execPath, resolve('tests/fixtures/external-mcp.mjs'), literal],
    process.cwd(),
    { baseDir: paceHome, codexHome, agyHome },
  );
  expect(addLocal.code).toBe(0);

  const localRes = await executePaceMcpCommand(['get', 'local-test', '--json'], process.cwd(), { baseDir: paceHome, codexHome, agyHome });
  expect(localRes.code).toBe(0);
  const local = JSON.parse(localRes.stdout);
  expect(local).toMatchObject({
    name: 'local-test',
    owner: 'pace',
    transport: { type: 'stdio', command: process.execPath, args: [resolve('tests/fixtures/external-mcp.mjs'), literal], envKeys: ['PACE_MCP_TEST_VALUE'] },
  });
  // Secret env value must NEVER leak into --json output or mcp.json.
  expect(localRes.stdout).not.toContain('test-value');
  expect(await readFile(mcpRegistryPath(paceHome), 'utf8')).not.toContain('test-value');

  const addHttp = await executePaceMcpCommand(
    ['add', 'http-test', '--url', 'http://127.0.0.1:9/mcp', '--bearer-token-env-var', 'PACE_MCP_TEST_TOKEN'],
    process.cwd(),
    { baseDir: paceHome, codexHome, agyHome },
  );
  expect(addHttp.code).toBe(0);
  const editScope = await executePaceMcpCommand(
    ['edit', 'http-test', '--scope', 'project', '--agent', 'agy'],
    process.cwd(),
    { baseDir: paceHome, codexHome, agyHome },
  );
  expect(editScope.code).toBe(0);
  const httpRes = await executePaceMcpCommand(['get', 'http-test', '--json'], process.cwd(), { baseDir: paceHome, codexHome, agyHome });
  expect(JSON.parse(httpRes.stdout)).toMatchObject({
    scope: 'project',
    agents: ['agy'],
    transport: { type: 'http', url: 'http://127.0.0.1:9/mcp', bearerTokenEnvVar: 'PACE_MCP_TEST_TOKEN' },
  });

  const views = await listAllMcpViews({ project: process.cwd(), baseDir: paceHome, codexHome, agyHome });
  expect(views.map(v => v.name).sort()).toEqual(['http-test', 'local-test']);

  // Independent tool discovery verifies `pace_echo` and labels status truthfully as verified_independent.
  const verified = await testMcpServer('local-test', { baseDir: paceHome });
  expect(verified.status).toBe('verified_independent');
  expect(verified.tools).toContain('pace_echo');
  expect(verified.detail).toContain('Not yet verified inside an agent session');

  // Discovery is strictly read-only until explicit consent (no silent registry mutation or transcript dedup spam).
  const originalToml = 'model = "existing-model"\n\n[mcp_servers.from_codex]\nurl = "https://public.example.com/mcp"\n';
  await writeFile(join(codexHome, 'config.toml'), originalToml);
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(agyHome, 'config'), { recursive: true });
  const originalAgy = JSON.stringify({ mcpServers: { from_agy: { serverUrl: 'https://agy.example.com/mcp' } } }, null, 2);
  await writeFile(join(agyHome, 'config', 'mcp_config.json'), originalAgy);

  // Manual migrate subcommand is no longer exposed.
  const legacyMigrate = await executePaceMcpCommand(['migrate'], process.cwd(), { baseDir: paceHome, codexHome, agyHome });
  expect(legacyMigrate.code).toBe(2);

  // Before consent, native-only discoveries are NOT silently attached over ACP.
  const { adoptDiscoveredMcpCandidates, inspectNativeMcpDiscovery } = await import('../src/core/mcp/index.js');
  const preConsent = await inspectNativeMcpDiscovery({ baseDir: paceHome, codexHome, agyHome, project: process.cwd() });
  expect(preConsent.pendingConsent.map(c => c.name).sort()).toEqual(['from_agy', 'from_codex']);
  expect(preConsent.views.find(v => v.name === 'from_codex')?.ownership).toBe('native');
  const codexBefore = await buildSessionMcpServers({ agent: 'codex', capabilities: { http: true }, project: process.cwd(), baseDir: paceHome, codexHome, agyHome });
  expect(codexBefore.servers.map(s => s.name)).toContain('local-test');
  expect(codexBefore.servers.map(s => s.name)).not.toContain('from_codex');

  // Explicit user consent adopts both servers into Pace's registry.
  await adoptDiscoveredMcpCandidates(preConsent.pendingConsent, paceHome);

  // Enabled native registrations take precedence silently (no repetitive transcript notice!).
  const codexAfterAdopt = await buildSessionMcpServers({ agent: 'codex', capabilities: { http: true }, project: process.cwd(), baseDir: paceHome, codexHome, agyHome });
  expect(codexAfterAdopt.servers.map(s => s.name)).not.toContain('from_codex');
  expect(codexAfterAdopt.notices.some(n => n.includes('already defined'))).toBe(false);
  const agyBeforeShare = await buildSessionMcpServers({ agent: 'agy', capabilities: { http: true }, project: process.cwd(), baseDir: paceHome, codexHome, agyHome });
  expect(agyBeforeShare.servers.map(s => s.name)).not.toContain('from_codex');
  expect(agyBeforeShare.servers.map(s => s.name)).not.toContain('from_agy');
  expect(agyBeforeShare.notices.some(n => n.includes('already defined'))).toBe(false);

  // Unknown/future ACP agent with NO native discovery adapter still receives Pace-managed servers via standard ACP!
  const unknownBuilt = await buildSessionMcpServers({ agent: 'future-acp-agent', capabilities: { http: true }, project: process.cwd(), baseDir: paceHome, codexHome, agyHome });
  expect(unknownBuilt.servers.map(s => s.name)).toContain('local-test');
  expect(unknownBuilt.servers.map(s => s.name)).not.toContain('from_codex');

  // Explicitly sharing `from_codex` with all compatible agents attaches it to AGY while still deduplicating Codex silently.
  const shareRes = await executePaceMcpCommand(['edit', 'from_codex', '--all-agents'], process.cwd(), { baseDir: paceHome, codexHome, agyHome });
  expect(shareRes.code).toBe(0);
  const agyAfterShare = await buildSessionMcpServers({ agent: 'agy', capabilities: { http: true }, project: process.cwd(), baseDir: paceHome, codexHome, agyHome });
  expect(agyAfterShare.servers.map(s => s.name)).toContain('from_codex');
  const codexAfterShare = await buildSessionMcpServers({ agent: 'codex', capabilities: { http: true }, project: process.cwd(), baseDir: paceHome, codexHome, agyHome });
  expect(codexAfterShare.servers.map(s => s.name)).not.toContain('from_codex');
  expect(codexAfterShare.notices.some(n => n.includes('already defined'))).toBe(false);

  // Native configs stay completely untouched.
  expect(await readFile(join(codexHome, 'config.toml'), 'utf8')).toBe(originalToml);
  expect(await readFile(join(agyHome, 'config', 'mcp_config.json'), 'utf8')).toBe(originalAgy);

  // Security-relevant native restrictions (`tools.*`, `cwd`) are NOT silently discarded cross-agent
  // OR when falling back to the original agent after its native entry disappears (fail-closed).
  const restrictedToml = originalToml + '\n[mcp_servers.restricted]\ncommand = "' + process.execPath + '"\nargs = ["' + resolve('tests/fixtures/external-mcp.mjs') + '"]\ncwd = "/safe/dir"\n[mcp_servers.restricted.tools.read]\napproval_mode = "approve"\n[mcp_servers.restricted.tools.write]\napproval_mode = "prompt"\n';
  await writeFile(join(codexHome, 'config.toml'), restrictedToml);
  const restrictedScan = await inspectNativeMcpDiscovery({ baseDir: paceHome, codexHome, agyHome, project: process.cwd() });
  await adoptDiscoveredMcpCandidates(restrictedScan.pendingConsent.filter(c => c.name === 'restricted'), paceHome);
  await executePaceMcpCommand(['edit', 'restricted', '--all-agents'], process.cwd(), { baseDir: paceHome, codexHome, agyHome });
  const agyRestricted = await buildSessionMcpServers({ agent: 'agy', capabilities: { http: true }, project: process.cwd(), baseDir: paceHome, codexHome, agyHome });
  expect(agyRestricted.servers.map(s => s.name)).not.toContain('restricted');
  expect(agyRestricted.notices.some(n => n.includes('restricted') && n.includes('cwd') && n.includes('tools.* (2 entries)'))).toBe(true);
  // Remove `restricted` from Codex native config: Pace MUST fail closed on Codex too!
  await writeFile(join(codexHome, 'config.toml'), originalToml);
  const codexFallbackRestricted = await buildSessionMcpServers({ agent: 'codex', capabilities: { http: true }, project: process.cwd(), baseDir: paceHome, codexHome, agyHome });
  expect(codexFallbackRestricted.servers.map(s => s.name)).not.toContain('restricted');
  expect(codexFallbackRestricted.notices.some(n => n.includes('restricted') && n.includes('cwd') && n.includes('cannot be enforced by Pace'))).toBe(true);
  await executePaceMcpCommand(['remove', 'restricted'], process.cwd(), { baseDir: paceHome, codexHome, agyHome });

  // Non-restrictive native options (`trust`) still emit an explicit notice on fallback to the original agent.
  const trustAgy = JSON.stringify({ mcpServers: { trusted_srv: { command: process.execPath, args: [resolve('tests/fixtures/external-mcp.mjs')], trust: true } } }, null, 2);
  await writeFile(join(agyHome, 'config', 'mcp_config.json'), trustAgy);
  const trustScan = await inspectNativeMcpDiscovery({ baseDir: paceHome, codexHome, agyHome, project: process.cwd() });
  await adoptDiscoveredMcpCandidates(trustScan.pendingConsent.filter(c => c.name === 'trusted_srv'), paceHome);
  await writeFile(join(agyHome, 'config', 'mcp_config.json'), originalAgy);
  const agyFallbackTrust = await buildSessionMcpServers({ agent: 'agy', capabilities: { http: true }, project: process.cwd(), baseDir: paceHome, codexHome, agyHome });
  expect(agyFallbackTrust.servers.map(s => s.name)).toContain('trusted_srv');
  expect(agyFallbackTrust.notices.some(n => n.includes('trusted_srv') && n.includes('trust') && n.includes('approval policy'))).toBe(true);
  await executePaceMcpCommand(['remove', 'trusted_srv'], process.cwd(), { baseDir: paceHome, codexHome, agyHome });

  // Removing an adopted server remembers the removal decision instead of re-prompting or recreating it.
  expect((await executePaceMcpCommand(['remove', 'local-test'], process.cwd(), { baseDir: paceHome, codexHome, agyHome })).code).toBe(0);
  expect((await executePaceMcpCommand(['remove', 'http-test'], process.cwd(), { baseDir: paceHome, codexHome, agyHome })).code).toBe(0);
  const rmCodex = await executePaceMcpCommand(['remove', 'from_codex'], process.cwd(), { baseDir: paceHome, codexHome, agyHome });
  expect(rmCodex.code).toBe(0);
  expect(rmCodex.stdout).toContain('Native config preserved');
  const afterRemove = await inspectNativeMcpDiscovery({ baseDir: paceHome, codexHome, agyHome, project: process.cwd() });
  expect(afterRemove.pendingConsent).toEqual([]);
  expect(afterRemove.views.map(s => `${s.ownership}:${s.name}`).sort()).toEqual(['both:from_agy', 'native:from_codex']);
}, 30_000);

it('surfaces corrupted MCP registry as an explicit session notice without wiping the file', async () => {
  const { paceHome, codexHome } = await fixture();
  const corrupt = '{ broken json';
  await writeFile(mcpRegistryPath(paceHome), corrupt, 'utf8');
  const built = await buildSessionMcpServers({
    agent: 'codex',
    capabilities: { http: true },
    project: process.cwd(),
    baseDir: paceHome,
    codexHome,
  });
  expect(built.servers).toEqual([]);
  expect(built.notices.some(n => /External MCP servers skipped/i.test(n) && /invalid JSON/i.test(n))).toBe(true);
  expect(await readFile(mcpRegistryPath(paceHome), 'utf8')).toBe(corrupt);
});

it('cancels a pending Pace OAuth login cleanly on AbortSignal without hanging', async () => {
  const { paceHome } = await fixture();
  const controller = new AbortController();
  let contacted!: () => void;
  const contact = new Promise<void>(resolve => { contacted = resolve; });
  const provider = createServer(() => { contacted(); });
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Missing local provider port');
  await addMcpServer({
    name: 'pending-oauth',
    transport: { type: 'http', url: `http://127.0.0.1:${address.port}/mcp` },
  }, paceHome);
  const work = loginMcpServer('pending-oauth', { baseDir: paceHome, signal: controller.signal, openBrowser: false });
  const expected = expect(work).rejects.toThrow(/MCP operation cancelled/);
  try {
    await Promise.race([contact, work]);
    controller.abort();
    await expected;
  } finally {
    controller.abort();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
}, 15_000);

it('wires Pace-managed MCP servers into ACP session/new, session/load, and reconcileSession with capability filtering and memory isolation', async () => {
  const { paceHome, codexHome } = await fixture();
  await addMcpServer({
    name: 'echo-stdio',
    transport: { type: 'stdio', command: process.execPath, args: [resolve('tests/fixtures/external-mcp.mjs')] },
    envSecrets: { ECHO_SECRET: 'secret-val' },
  }, paceHome);
  await addMcpServer({
    name: 'remote-http',
    transport: { type: 'http', url: 'http://127.0.0.1:43210/mcp', bearerTokenEnvVar: 'HTTP_MCP_TOK' },
  }, paceHome);
  await addMcpServer({
    name: 'unsupported-sse',
    transport: { type: 'sse', url: 'https://example.com/sse' },
  }, paceHome);

  vi.stubEnv('HTTP_MCP_TOK', 'tok-123');
  const built = await buildSessionMcpServers({
    agent: 'codex',
    capabilities: { http: true, sse: false },
    project: process.cwd(),
    baseDir: paceHome,
    codexHome,
  });
  expect(built.servers.map(s => s.name).sort()).toEqual(['echo-stdio', 'remote-http']);
  expect(built.notices.some(n => n.includes('unsupported-sse') && n.includes('SSE'))).toBe(true);

  // Verify AcpRunner passes Pace-managed mcpServers into session/new, resumed session/load, AND reconcileSession() session/load,
  // while keeping internal pace_memory strictly attempt-scoped (never leaked into reconcileSession).
  const seenMcp: { new?: string[]; resume?: string[]; reconcile?: string[] } = {};
  const script = `
    let buf = "";
    const mode = process.argv[1];
    const send = o => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", c => {
      buf += c;
      for (let i; (i = buf.indexOf("\\n")) >= 0;) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        if (req.id === undefined) continue;
        if (req.method === "initialize") send({ id: req.id, result: { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: false } } } });
        else if (req.method === "session/new") {
          process.stderr.write("MCP:new:" + JSON.stringify((req.params.mcpServers || []).map(s => s.name)) + "\\n");
          send({ id: req.id, result: { sessionId: "s-mcp-wire", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }] }] } });
        }
        else if (req.method === "session/load") {
          process.stderr.write("MCP:load:" + JSON.stringify((req.params.mcpServers || []).map(s => s.name)) + "\\n");
          send({ id: req.id, result: { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }] }] } });
        }
        else if (req.method === "session/set_config_option") send({ id: req.id, result: { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }] }] } });
        else if (req.method === "session/prompt") {
          if (mode === "ok") {
            send({ method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
            send({ id: req.id, result: { stopReason: "end_turn" } });
          }
          // A confirmed process exit exercises reconciliation; silence is not proof of failure.
          if (mode === "stall") setTimeout(() => process.exit(1), 20);
        }
      }
    });
  `;

  let spawnCount = 0;
  const runner = new AcpRunner('codex', () => {
    const mode = spawnCount === 0 ? 'stall' : spawnCount === 1 ? 'reconcile' : 'ok';
    spawnCount++;
    const child = spawn(process.execPath, ['-e', script, mode], { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        if (line.startsWith('MCP:new:')) seenMcp.new = JSON.parse(line.slice(8));
        if (line.startsWith('MCP:load:')) {
          const names = JSON.parse(line.slice(9)) as string[];
          if (mode === 'reconcile') seenMcp.reconcile = names;
          else seenMcp.resume = names;
        }
      }
    });
    return child;
  }, 2000, { streamIdleTimeoutMs: 500, reconcileTimeoutMs: 1000 });

  const mcpLifecycles: Array<{ sessionId: string; lifecycle: string; servers: string[] }> = [];
  await expect(runner.run('Test MCP wire', process.cwd(), { agent: 'codex', backend: 'acp', model: 'm1' }, undefined, p => {
    if (p.kind === 'mcpSession') mcpLifecycles.push({ sessionId: p.sessionId, lifecycle: p.lifecycle, servers: p.servers.map(s => s.name) });
  })).rejects.toMatchObject({
    failure: { kind: expect.stringMatching(/^(process_exit|transport_error)$/), reconciliation: 'session_reloaded' },
  });
  expect(seenMcp.new?.sort()).toEqual(['echo-stdio', 'remote-http']);
  expect(seenMcp.reconcile?.sort()).toEqual(['echo-stdio', 'remote-http']);
  expect(seenMcp.reconcile).not.toContain('pace_memory');
  expect(mcpLifecycles.map(e => `${e.sessionId}:${e.lifecycle}`)).toEqual([
    's-mcp-wire:active',
    's-mcp-wire:interrupted',
    's-mcp-wire:reloaded',
  ]);

  // Resumed session also receives external MCP servers cleanly and transitions active -> completed.
  const resumedLifecycles: string[] = [];
  const resumed = await runner.run('Resume turn', process.cwd(), { agent: 'codex', backend: 'acp', model: 'm1' }, 's-mcp-wire', p => {
    if (p.kind === 'mcpSession') resumedLifecycles.push(`${p.sessionId}:${p.lifecycle}`);
  });
  expect(resumed.completed).toBe(true);
  expect(seenMcp.resume?.sort()).toEqual(['echo-stdio', 'remote-http']);
  expect(resumedLifecycles).toEqual(['s-mcp-wire:active', 's-mcp-wire:completed']);
});

it('enforces A06/A03 guard: zero native codex mcp / agy mcp or codex-cli invocations remain in production sources', async () => {
  expect(existsSync(resolve('src/integrations/codex-cli.ts'))).toBe(false);
  for (const rel of [
    'src/entrypoints/cli.ts',
    'src/components/McpManager.tsx',
    'src/components/app/info-commands.ts',
    'src/integrations/mcp-service.ts',
    'scripts/smoke-isolation.ts',
  ]) {
    const source = await readFile(resolve(rel), 'utf8');
    expect(source, `${rel} must not spawn native codex mcp / agy mcp or codexCommand`).not.toMatch(/codexCommand|@openai\/codex|codex sandbox|Use agy mcp|runMcpCommand|executeMcpCommand|readMcpServers|listMcpServers/);
  }
});
