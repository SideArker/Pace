import { afterEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { VexRouter, vexServerPath } from '../src/core/vex/client.js';
import { PACE_VERSION } from '../src/shared/version.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { PaceStore, newSession } from '../src/core/sessions.js';
import type { Config, Route } from '../src/shared/types.js';
import type { AgentRunner } from "../src/core/agent.js";
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let directory: string | undefined;
afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }); directory = undefined; });

it('uses one persistent MCP connection and selects a validated route before Codex', async () => {
  directory = await mkdtemp(join(tmpdir(), 'pace-vex-'));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new Server({ name: 'mock-vex', version: '1' }, { capabilities: { tools: {} } });
  const calls: unknown[] = [];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'vex_choose', inputSchema: { type: 'object' } }] }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    calls.push(request.params);
    const ids = (request.params.arguments?.options as { id: string }[]).map(option => option.id);
    const choice = ids.includes('closed') ? 'unknown' : ids.includes('single') ? 'single' : '1:high';
    return { content: [{ type: 'text', text: 'decision' }], structuredContent: { contractVersion: '1', choice, abstained: false, confidence: .9, probabilities: Object.fromEntries(ids.map(id => [id, id === choice ? .9 : .1 / (ids.length - 1)])) } };
  });
  await server.connect(serverTransport);
  const vex = new VexRouter('', () => clientTransport);
  const seen: Route[] = [];
  const runner: AgentRunner = { async run(_prompt, _project, route) { seen.push(route); return { result: 'done', completed: true }; } };
  const config: Config = { schemaVersion: 2, routingMode: 'auto', defaultRoute: { agent: "codex", backend: "acp", model: 'gpt-6-luna', effort: 'medium' }, models: [{ agent: "codex", backend: "acp", model: 'gpt-6-luna', efforts: ['medium'] }, { agent: "codex", backend: "acp", model: 'gpt-6-sol', efforts: ['high'] }] };
  const orchestrator = new Orchestrator(new PaceStore(directory), runner, vex);
  try {
    await vex.start();
    expect(server.getClientVersion()).toEqual({ name: 'pace', version: PACE_VERSION });
    await orchestrator.turn('first task', newSession('/project', 'auto'), config, () => {});
    await orchestrator.turn('second task', newSession('/project', 'auto'), config, () => {});
    expect(calls).toHaveLength(4);
    expect(calls[0]).toMatchObject({ name: 'vex_choose', arguments: { options: [{ id: 'single' }, { id: 'scout' }, { id: 'plan' }, { id: 'scout_plan' }, { id: 'clarify' }] } });
    expect(calls[1]).toMatchObject({ name: 'vex_choose', arguments: { options: [{ id: '0:medium' }, { id: '1:high' }] } });
    expect(seen).toEqual([{ agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' }, { agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' }]);
  } finally { await vex.close(); await server.close(); }
});

it('waits for a Vex decision that takes longer than twelve seconds', async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new Server({ name: 'slow-vex', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'vex_choose', inputSchema: { type: 'object' } }] }));
  server.setRequestHandler(CallToolRequestSchema, async () => {
    await new Promise(resolve => setTimeout(resolve, 13_000));
    return { content: [{ type: 'text', text: 'decision' }], structuredContent: { choice: 'first' } };
  });
  await server.connect(serverTransport);
  const vex = new VexRouter('', () => clientTransport);
  try {
    await vex.start();
    vi.useFakeTimers();
    const decision = vex.choose({ question: 'Pick one', context: {}, options: [{ id: 'first', description: 'First' }, { id: 'second', description: 'Second' }], constraints: 'Choose one.', decisionType: 'routing' });
    await vi.advanceTimersByTimeAsync(13_000);
    await expect(decision).resolves.toMatchObject({ choice: 'first' });
  } finally {
    vi.useRealTimers();
    await vex.close();
    await server.close();
  }
});

it('blocks a coding turn when the Vex tool fails', async () => {
  directory = await mkdtemp(join(tmpdir(), 'pace-vex-'));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new Server({ name: 'mock-vex', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'vex_choose', inputSchema: { type: 'object' } }] }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: true, http_status: 503, error_detail: 'upstream unavailable' }) }] }));
  await server.connect(serverTransport);
  const vex = new VexRouter('', () => clientTransport);
  const config: Config = { schemaVersion: 2, routingMode: 'auto', defaultRoute: { agent: "codex", backend: "acp", model: 'gpt-6-luna', effort: 'medium' }, models: [{ agent: "codex", backend: "acp", model: 'gpt-6-luna', efforts: ['medium'] }, { agent: "codex", backend: "acp", model: 'gpt-6-sol', efforts: ['high'] }] };
  const seen: Route[] = [];
  const runner: AgentRunner = { async run(_prompt, _project, route) { seen.push(route); return { result: 'done', completed: true }; } };
  const orchestrator = new Orchestrator(new PaceStore(directory), runner, vex);
  try {
    await expect(orchestrator.turn('first', newSession('/project', 'auto'), config, () => {})).rejects.toMatchObject({ source: 'decision', message: expect.stringContaining('HTTP 503') });
    expect(seen).toEqual([]);
  } finally { await vex.close(); await server.close(); }
});

it('reports provider token limits without exposing the provider response body', async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new Server({ name: 'limited-vex', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'vex_choose', inputSchema: { type: 'object' } }] }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({
    error: true, http_status: 400,
    error_detail: { error: { message: 'HTTP 400: {"detail":{"error_type":"max_tokens_exceeded"}}', private_data: 'sk-or-test-secret' } },
  }) }] }));
  await server.connect(serverTransport);
  const vex = new VexRouter('', () => clientTransport);
  try {
    const failure = await vex.choose({ question: 'Pick', context: {}, options: [{ id: 'a', description: 'A' }, { id: 'b', description: 'B' }], constraints: 'Pick one', decisionType: 'routing' }).catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toContain('HTTP 400');
    expect(failure.message).toContain('max_tokens_exceeded');
    expect(failure.message).not.toContain('sk-or-test-secret');
    expect(failure.message).not.toContain('private_data');
  } finally { await vex.close(); await server.close(); }
});

it('uses the configured route when the MCP connection fails', async () => {
  directory = await mkdtemp(join(tmpdir(), 'pace-vex-'));
  const config: Config = { schemaVersion: 2, routingMode: 'auto', defaultRoute: { agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' }, models: [{ agent: "codex", backend: "acp", model: 'gpt-6-sol', efforts: ['high'] }] };
  const runner: AgentRunner = { async run() { return { result: 'Done', completed: true }; } };
  const orchestrator = new Orchestrator(new PaceStore(directory), runner, {
    async verify() { throw new Error('MCP disconnected'); },
    async choose() { throw new Error('Vex should not be called'); },
  });
  const outcome = await orchestrator.turn('first', newSession('/project', 'auto'), config, () => {});
  expect(outcome.result).toBe('Done');
  expect(outcome.note).toContain('Vex unavailable');
});

it('resolves the explicitly selected or installed Vex MCP server path', () => {
  const path = vexServerPath();
  expect(path).toBeDefined();
  if (process.env.VEX_SERVER_PATH) expect(path).toBe(process.env.VEX_SERVER_PATH);
  else expect(path).toMatch(/@sidearker[\\/]vex-mcp[\\/]dist[\\/]index\.js$/);
});

it('enforces the shared final-payload budget at the MCP boundary for every request factory and inline source choice', async () => {
  const { shapeRequest, stageRequest, controlRequest, assessmentRequest } = await import('../src/core/vex/requests.js');
  const { VEX_PAYLOAD_BUDGET } = await import('../src/core/vex/context.js');
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new Server({ name: 'budget-vex', version: '1' }, { capabilities: { tools: {} } });
  const received: unknown[] = [];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'vex_choose', inputSchema: { type: 'object' } }] }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    received.push(request.params);
    expect(Buffer.byteLength(JSON.stringify(request.params))).toBeLessThanOrEqual(VEX_PAYLOAD_BUDGET);
    expect(request.params.arguments?.context).toBeDefined();
    return { content: [], structuredContent: { choice: 'test' } };
  });
  await server.connect(serverTransport);
  const router = new VexRouter('', () => clientTransport);
  const session = newSession('/project', 'auto');
  session.activeTask = { id: 'task', originalRequest: 'Work', instructions: [] };
  session.turns = Array.from({ length: 20 }, (_, i) => ({ prompt: 'Question '.repeat(500), result: 'long history '.repeat(10_000), at: String(i) }));
  session.attempts = [{ id: 'a', taskId: 'task', stage: 'final', role: 'main', generation: 1, route: { agent: "codex", backend: "acp" }, status: 'completed', startedAt: 'now', observations: [{ kind: 'answer', text: 'evidence '.repeat(10_000) }] }];
  const models = [{ agent: "codex", backend: "acp", model: 'gpt-6.1-sol', efforts: ['medium' as const] }];
  try {
    for (const request of [shapeRequest('Work', session.turns, models), stageRequest('Work', session.turns, models, 'Main'), stageRequest('Question', session.turns, models, 'Side'), controlRequest('Continue', session), assessmentRequest(session, 'a'),
      { question: 'Which source?', constraints: 'One source', decisionType: 'routing' as const, options: [{ id: 's', description: 'Source' }], context: { request: 'Use source', sources: [{ id: 's', result: 'result '.repeat(20_000) }] } },
    ]) await router.choose(request);
    expect(received).toHaveLength(6);
  } finally { await router.close(); await server.close(); }
});
