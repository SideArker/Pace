import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PaceStore, newSession } from '../src/core/sessions.js';
import { projectKey } from '../src/core/session-model.js';
import { DEFAULT_CONFIG, automaticModels } from '../src/shared/config.js';
import { preparePlanExecution, saveRoutingSelection } from '../src/core/operations.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import type { AgentRunner } from '../src/core/agent.js';
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
it('preserves a no-effort manual AGY route through execute, verify and revise without Vex', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pace-acp-routing-')); roots.push(root);
  const store = new PaceStore(root);
  const route = { agent: 'agy', backend: 'acp', model: 'same-model', settings: { modeId: 'native-mode' } };
  const config = { ...structuredClone(DEFAULT_CONFIG), models: [{ agent: 'agy', backend: 'acp', model: 'same-model', efforts: [] }], defaultRoute: route };
  const vex = { decide: vi.fn(() => { throw new Error('Vex must not be used'); }), verify: vi.fn() };
  const run = vi.fn<AgentRunner['run']>(async (_p, _cwd, selected, _id, progress) => { expect(selected).toEqual(route); await progress({ kind: 'thread', text: 'native-agy' }); return { result: 'Done', completed: true, threadId: 'native-agy', route: selected }; });
  const orchestrator = new Orchestrator(store, { run }, vex);
  const source = newSession(root, 'manual', 'planning'); source.route = route; source.plan = '# Plan\nImplement';
  await store.save(source);
  const execution = await preparePlanExecution(store, source, config);
  expect(execution.session).toMatchObject({ routingMode: 'manual', route });
  await orchestrator.turn(execution.prompt, execution.session, config, () => {}, undefined, true, 'execute_plan');
  await orchestrator.turn('Verify read-only', source, config, () => {}, undefined, true, 'verify_plan');
  await orchestrator.turn('Revise accepted findings', source, config, () => {}, undefined, true, 'revise_plan');
  expect(run).toHaveBeenCalledTimes(3); expect(vex.decide).not.toHaveBeenCalled(); expect(vex.verify).not.toHaveBeenCalled();
});
it('offers enabled native ACP agents independently of pricing', () => {
  const native = { agent: 'codex', backend: 'acp', model: 'unpriced', efforts: [] };
  expect(automaticModels([native, { ...native, agent: 'agy' }, { ...native, agent: 'other' }, { ...native, enabled: false }])).toEqual([native, { ...native, agent: 'agy' }]);
});

it('lets the runtime explicitly resume a Codex native reference through ACP without aliasing another agent', async () => {
  const { AgentRuntime } = await import('../src/integrations/agent-runtime.js');
  const runtime = new AgentRuntime();
  expect(runtime.resumeReference({ agent: 'codex', backend: 'app-server', id: 'native-id' }, { agent: 'codex', backend: 'acp', model: 'same' })).toEqual({ agent: 'codex', backend: 'acp', id: 'native-id' });
  expect(runtime.resumeReference({ agent: 'agy', backend: 'acp', id: 'other' }, { agent: 'codex', backend: 'acp', model: 'same' })).toBeUndefined();
});

it('switches an imported legacy Codex conversation with an active workflow to Codex ACP and AGY ACP without invalidating session persistence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pace-acp-imported-switch-')); roots.push(root);
  const project = join(root, 'project'); await mkdir(project, { recursive: true });
  const store = new PaceStore(join(root, 'store'));
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const legacyDir = join(store.baseDir, 'sessions', projectKey(project));
  await mkdir(legacyDir, { recursive: true });
  await writeFile(join(legacyDir, `${sessionId}.json`), JSON.stringify({
    id: sessionId, projectPath: project, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    routingMode: 'manual', route: { model: 'gpt-6.1-sol', effort: 'high' }, threadId: 'native-codex-thread', threadTurnCount: 1,
    activeSkills: [], skillOptions: {}, turns: [{ prompt: 'Initial work', result: 'Initial result', at: '2026-12-01T00:00:00.000Z', route: { model: 'gpt-6.1-sol', effort: 'high' } }],
    activeTask: { id: 'task-1', originalRequest: 'Initial work', instructions: [], workflow: { version: 1, generation: 1, shape: 'single', stage: 'final', source: 'user', mainRoute: { model: 'gpt-6.1-sol', effort: 'high' }, mainThreadId: 'native-codex-thread' } },
  }));
  let session = (await store.load(project, sessionId))!;
  expect(session.activeTask?.workflow?.mainAgentSession).toEqual({ agent: 'codex', backend: 'acp', id: 'native-codex-thread' });
  const codexAcp = { agent: 'codex', backend: 'acp', model: 'gpt-6.1-sol', effort: 'low', settings: { modeId: 'workspace-write' } };
  session = await saveRoutingSelection(store, session, codexAcp, false);
  const seenThreads: (string | undefined)[] = [];
  const runner: AgentRunner = {
    resumeReference: (ref, target) => ref.agent === 'codex' && ref.backend === 'app-server' && target.agent === 'codex' && target.backend === 'acp' ? { agent: 'codex', backend: 'acp', id: ref.id } : undefined,
    run: async (_prompt, _cwd, selected, threadId, progress) => {
      seenThreads.push(threadId);
      const id = threadId ?? `${selected.agent}-fresh`;
      await progress({ kind: 'thread', text: id });
      return { result: `${selected.agent} ok`, completed: true, threadId: id, agentSession: { agent: selected.agent, backend: selected.backend, id }, route: selected };
    },
  };
  const config = { ...structuredClone(DEFAULT_CONFIG), routingMode: 'manual' as const, defaultRoute: codexAcp, models: [{ ...codexAcp, efforts: ['low'] }, { agent: 'agy', backend: 'acp', model: 'gemini-4-neon', efforts: [] }] };
  await new Orchestrator(store, runner).turn('Continue in Codex ACP', session, config, () => {}, undefined, false);
  expect(seenThreads).toEqual(['native-codex-thread']);
  const agyAcp = { agent: 'agy', backend: 'acp', model: 'gemini-4-neon' };
  session = await saveRoutingSelection(store, session, agyAcp, false);
  await new Orchestrator(store, runner).turn('Continue in AGY ACP', session, config, () => {}, undefined, false);
  expect(seenThreads).toEqual(['native-codex-thread', undefined]);
  expect(session.agentSession).toEqual({ agent: 'agy', backend: 'acp', id: 'agy-fresh' });
});

it('preserves image attachments across recursive execute_plan dispatch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pace-acp-execute-attachments-')); roots.push(root);
  const store = new PaceStore(root);
  const route = { agent: 'agy', backend: 'acp', model: 'same-model', settings: { modeId: 'native-mode' } };
  const config = { ...structuredClone(DEFAULT_CONFIG), models: [{ agent: 'agy', backend: 'acp', model: 'same-model', efforts: [] }], defaultRoute: route };
  const att = {
    id: '55555555-5555-4555-8555-555555555555',
    kind: 'image' as const,
    number: 1,
    path: join(root, 'plan.png'),
    mimeType: 'image/png' as const,
    width: 32,
    height: 16,
  };
  let seenAttachments: unknown;
  const run = vi.fn<AgentRunner['run']>(async (_p, _cwd, selected, _id, progress, _signal, _mode, _roots, _approval, _dir, _mem, _policy, attachments) => {
    seenAttachments = attachments;
    await progress({ kind: 'thread', text: 'native-exec' });
    return { result: 'Done', completed: true, threadId: 'native-exec', route: selected };
  });
  const source = newSession(root, 'manual', 'planning'); source.route = route; source.plan = '# Plan\nImplement';
  await store.save(source);
  await new Orchestrator(store, { run }).turn('/execute [Image #1]', source, config, () => {}, undefined, true, 'execute_plan', undefined, undefined, undefined, [att]);
  expect(run).toHaveBeenCalledTimes(1);
  expect(seenAttachments).toEqual([att]);
});
