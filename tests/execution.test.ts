import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Orchestrator } from '../src/core/orchestrator.js';
import { PaceStore, newSession, undoConversationTurn } from '../src/core/sessions.js';
import { type AgentRunner, type Progress } from "../src/core/agent.js";
import type { Config, Route } from '../src/shared/types.js';
import type { VexRequest } from '../src/core/vex/client.js';
import { decision, singleVex } from './routing-fixture.js';
import { checkpointDue } from '../src/core/checkpoint.js';
import { executePlanPrompt } from '../src/core/orchestrator-helpers.js';
import { saveGlobalMemory } from '../src/core/memory/global.js';

vi.mock("../src/core/routing/pricing.js", async original => {
  const module = await original<typeof import("../src/core/routing/pricing.js")>();
  return { ...module, refreshVersionManifest: async () => module.currentVersionManifest() };
});
let dir: string;
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });
const config: Config = { schemaVersion: 2, routingMode: 'auto', defaultRoute: { agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' }, models: [
  { agent: "codex", backend: "acp", model: 'gpt-6-luna', efforts: ['low'] }, { agent: "codex", backend: "acp", model: 'gpt-6-sol', efforts: ['medium', 'high'] },
] };
async function writePromptPlan(prompt: string, content: string) {
  const path = prompt.match(/The saved plan path is (\/[^\n]+?\.pace-plan\.md)/)?.[1];
  if (!path) throw new Error('Planning prompt omitted artifact path');
  await writeFile(path, content);
}

it('keeps the existing thread when routing changes model', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const calls: { id?: string; route: Route; prompt: string }[] = [];
  const runner: AgentRunner = { async run(prompt, _project, route, id, progress) {
    calls.push({ id, route, prompt });
    if (!id) await progress({ kind: 'thread', text: 'thread-1' });
    return { threadId: 'thread-1', result: 'done', completed: true };
  } };
  const session = newSession('/example/project', 'auto');
  const store = new PaceStore(dir);
  const vex = { choose: async (request: VexRequest) => decision(request, request.options[0]?.id === 'continue' ? 'replace' : request.options[0]?.id === 'single' ? 'single' : request.context.originalRequest === 'first' ? '0:high' : '0:medium') };
  const orchestrator = new Orchestrator(store, runner, vex);
  await orchestrator.turn('first', session, config, () => {});
  await orchestrator.turn('second', session, config, () => {});
  expect(calls[0]).toMatchObject({ id: undefined, route: { agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' } });
  expect(calls[1]).toMatchObject({ id: 'thread-1', route: { agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'medium' } });
  expect(calls[1]?.prompt).not.toContain('Retained conversation:');
  expect((await store.latest('/example/project'))?.turns).toHaveLength(2);
});

it('falls back to the configured route after one HTTP 403 and records the failed decision', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const choose = vi.fn(async () => { throw new Error('Vex decision tool failed (HTTP 403)'); });
  const routes: Route[] = [];
  const runner: AgentRunner = { async run(_prompt, _project, route) {
    routes.push(route);
    return { result: 'Done', completed: true };
  } };
  const session = newSession(dir, 'auto');
  const outcome = await new Orchestrator(new PaceStore(dir), runner, { choose }).turn('Implement the fix', session, config, () => {});
  expect(choose).toHaveBeenCalledTimes(1);
  expect(routes).toEqual([config.defaultRoute]);
  expect(outcome.note).toContain('Vex unavailable');
  expect(session.activeTask?.workflow?.source).toBe('policy');
  expect(session.turns.at(-1)?.promptTrace?.calls[0]?.assembledPrompt).toContain('structured user input tool');
  expect(session.controlDecisions).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: 'vex', failed: true, requests: 1 }),
    expect.objectContaining({ source: 'policy', choice: 'single', requests: 0 }),
  ]));
});

it('records a failed Vex connection before using the configured route', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const choose = vi.fn();
  const session = newSession(dir, 'auto');
  const outcome = await new Orchestrator(new PaceStore(dir), { run: async () => ({ result: 'Done', completed: true }) },
    { verify: async () => { throw new Error('HTTP 403'); }, choose }).turn('Implement the fix', session, config, () => {});
  expect(choose).not.toHaveBeenCalled();
  expect(outcome.route).toEqual(config.defaultRoute);
  expect(session.controlDecisions).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: 'vex', objective: 'connection', failed: true, requests: 0 }),
    expect.objectContaining({ source: 'policy', requests: 0 }),
  ]));
});

it('reroutes a saved Luna low completion stage and rejects an explicit Luna low completion route', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const routes: Route[] = [];
  const runner: AgentRunner = { run: async (_prompt, _project, route) => { routes.push(route); return { result: 'Done', completed: true }; } };
  const low: Route = { agent: "codex", backend: "acp", model: 'gpt-6-luna', effort: 'low' };
  const session = newSession(dir, 'auto');
  session.route = low;
  session.activeTask = { id: 'task', originalRequest: 'Implement the fix', instructions: [], workflow: {
    version: 1, generation: 1, shape: 'single', stage: 'final', mainRoute: low, source: 'vex',
  } };
  const vex = { choose: async (request: VexRequest) => decision(request,
    request.options.some(option => option.id === 'continue') ? 'continue' : request.options[0]!.id) };
  await new Orchestrator(new PaceStore(dir), runner, vex).turn('Continue', session, config, () => {});
  expect(routes).toEqual([{ agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'medium' }]);
  const manual = newSession(dir, 'manual');
  manual.route = low;
  await expect(new Orchestrator(new PaceStore(dir), runner, vex).turn('Implement', manual,
    { ...config, routingMode: 'manual' }, () => {})).rejects.toThrow('Luna low cannot run a completion turn');
  expect(routes).toHaveLength(1);
});

it('starts a fresh thread after global preference changes and disabling, retaining conversation history', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-global-thread-test-'));
  const project = join(dir, 'repo'); await mkdir(project);
  const session = newSession(project, 'manual'), store = new PaceStore(join(dir, 'profile'));
  const run = vi.fn(async (_prompt: string, _project: string, _route: Route, thread?: string) => ({ completed: true, threadId: thread ?? `thread-${run.mock.calls.length}`, result: 'Done' }));
  const orchestrator = new Orchestrator(store, { run }, singleVex('1:high'));
  let global = await saveGlobalMemory({ enabled: true, content: 'Prefer Polish.' }, store.baseDir, null);
  await orchestrator.turn('Inspect the repo', session, { ...config, routingMode: 'manual' }, () => {});
  const firstThread = session.threadId;
  session.verifierThreadId = 'old-verifier';
  global = await saveGlobalMemory({ enabled: true, content: 'Prefer English.' }, store.baseDir, global.revision);
  await orchestrator.turn('Continue inspecting', session, { ...config, routingMode: 'manual' }, () => {});
  expect(run.mock.calls[1]?.[3]).toBeUndefined(); expect(session.threadId).not.toBe(firstThread);
  expect(run.mock.calls[1]?.[0]).toContain('Inspect the repo'); expect(session.verifierThreadId).toBeUndefined();
  await saveGlobalMemory({ ...global, enabled: false }, store.baseDir, global.revision);
  await orchestrator.turn('Continue', session, { ...config, routingMode: 'manual' }, () => {});
  expect(run.mock.calls[2]?.[3]).toBeUndefined();
  expect(run.mock.calls[2]?.[10]?.global).toBeUndefined();
});

it('lets Vex route paraphrased implementation follow-ups using conversation state', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const session = newSession('/example/project', 'auto');
  session.threadId = 'thread-1';
  session.tasks = [{ id: 'csv', text: 'Implement CSV writer', completed: false, source: 'agent' }];
  session.turns.push({ prompt: 'Plan a CSV export and tests. No edits yet.', result: 'I found the export code. The implementation remains.', at: '2026-09-30' });
  const requests: VexRequest[] = [];
  const calls: { prompt: string; route: Route }[] = [];
  const runner: AgentRunner = { async run(prompt, _project, route) {
    calls.push({ prompt, route });
    return { threadId: 'thread-1', result: 'Implemented and tested', completed: true };
  } };
  const vex = { choose: async (request: VexRequest) => {
    requests.push(request);
    if (request.options.some(option => option.id === 'closed')) return decision(request, 'unknown');
    return decision(request, request.options[0]?.id === 'continue' ? 'continue' : request.options[0]?.id === 'single' ? 'single' : '0:high');
  } };
  const orchestrator = new Orchestrator(new PaceStore(dir), runner, vex);
  await orchestrator.turn('Could you turn that plan into working code?', session, config, () => {});
  expect(requests[1]?.context).toMatchObject({
    originalRequest: 'Could you turn that plan into working code?',
    recentConversation: [{ user: 'Plan a CSV export and tests. No edits yet.', assistant: 'I found the export code. The implementation remains.' }],
    conversationState: { openTasks: ['Implement CSV writer'], hasCodexThread: true },
  });
  expect(requests[0]?.context.conversationState).toMatchObject({ activeTask: { originalRequest: 'Plan a CSV export and tests. No edits yet.' } });
  expect(requests[2]?.options.map(option => option.id)).toEqual(['0:medium', '0:high']);
  expect(calls[0]?.route).toEqual({ agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' });
  expect(calls[0]?.prompt).toMatch(/^Could you turn that plan into working code\?/);
  expect(calls[0]?.prompt).not.toContain('Follow-up task context:');
});

it('reroutes an active task when its saved model has been disabled', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-disabled-task-route-'));
  const routes: Route[] = [];
  const runner: AgentRunner = { async run(_prompt, _project, route) {
    routes.push(route);
    return { result: 'Continued', completed: true };
  } };
  const session = newSession('/example/project', 'auto');
  session.route = { agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' };
  session.turns.push({ prompt: 'Implement the feature', result: 'In progress', at: '2026-11-01' });
  session.activeTask = { originalRequest: 'Implement the feature', instructions: [], workflow: {
    version: 1, generation: 1, shape: 'single', stage: 'final',
    mainRoute: { agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' }, source: 'vex',
  } };
  const vex = { choose: async (request: VexRequest) => decision(request,
    request.options.some(option => option.id === 'continue') ? 'continue' : request.options[0]!.id) };
  const events: Progress[] = [];
  const available: Config = { ...config, models: [
    { agent: "codex", backend: "acp", model: 'gpt-6-luna', efforts: ['medium'] },
    { agent: "codex", backend: "acp", model: 'gpt-6-sol', efforts: ['high'], enabled: false },
  ] };
  await new Orchestrator(new PaceStore(dir), runner, vex).turn('Continue', session, available, event => { events.push(event); });
  expect(routes).toEqual([{ agent: "codex", backend: "acp", model: 'gpt-6-luna', effort: 'medium' }]);
  expect(events).toContainEqual(expect.objectContaining({ kind: 'system', text: expect.stringContaining('Saved task route gpt-6-sol is unavailable') }));
});

it('continues a saved task when Vex would otherwise ask for the deliverable again', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const session = newSession('/example/project', 'auto');
  session.threadId = 'thread-1';
  session.activeTask = { originalRequest: 'Implement CSV export and tests', instructions: ['Use the existing writer'], latestOutcome: 'Usage limit before completion', failed: true };
  session.turns.push({ prompt: 'BRO CONTINUE', result: 'Usage limit', failed: true, at: '2026-10-05' });
  const requests: VexRequest[] = [];
  let executionPrompt = '';
  const runner: AgentRunner = { async run(prompt) {
    executionPrompt = prompt;
    return { threadId: 'thread-1', result: 'Implemented CSV export and tests', completed: true };
  } };
  const vex = { choose: async (request: VexRequest) => {
    requests.push(request);
    if (request.options.some(option => option.id === 'closed')) return decision(request, 'unknown');
    return decision(request, request.options[0]?.id === 'continue' ? 'continue' : request.options.some(option => option.id === 'closed') ? 'partial' : request.options[0]?.id ?? '1:high');
  } };
  const outcome = await new Orchestrator(new PaceStore(dir), runner, vex).turn('BRO CONTINUE', session, config, () => {});
  expect(requests[0]?.options.map(option => option.id)).toContain('clarify');
  expect(requests[0]?.context.conversationState).toMatchObject({ activeTask: { originalRequest: 'Implement CSV export and tests' } });
  expect(JSON.stringify(requests)).toContain('Usage limit before completion');
  expect(JSON.stringify(requests)).toContain('"assistant":"Usage limit"');
  expect(executionPrompt).toContain("Use this agent session's earlier conversation and tool history");
  expect(executionPrompt).not.toContain("Pace's saved task brief");
  expect(outcome.result).toBe('Implemented CSV export and tests');
  expect(session.activeTask?.originalRequest).toBe('Implement CSV export and tests');
});

it('routes a continuation into the Codex thread when Pace lacks the original task brief', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const session = newSession('/example/project', 'auto');
  session.threadId = 'thread-with-history';
  session.turns.push({ prompt: 'BRO CONTINUE', result: 'What outcome would you like?', routeNote: 'Vex requested clarification', at: '2026-10-05' });
  const requests: VexRequest[] = [];
  let sentThread: string | undefined;
  let sentPrompt = '';
  const runner: AgentRunner = { async run(prompt, _project, _route, id) {
    sentThread = id;
    sentPrompt = prompt;
    return { threadId: id, result: 'Continued original work', completed: true };
  } };
  const vex = { choose: async (request: VexRequest) => {
    requests.push(request);
    if (request.options.some(option => option.id === 'closed')) return decision(request, 'unknown');
    return decision(request, request.options[0]?.id === 'continue' ? 'continue' : request.options.some(option => option.id === 'closed') ? 'partial' : request.options[0]?.id ?? '1:high');
  } };
  const outcome = await new Orchestrator(new PaceStore(dir), runner, vex).turn('BRO CONTINUE', session, config, () => {});
  expect(requests[0]?.options.map(option => option.id)).toEqual(['continue', 'reroute', 'replan', 'replace', 'clarify']);
  expect(requests[1]?.options.map(option => option.id)).toEqual(['single', 'plan', 'scout_plan']);
  expect(sentThread).toBe('thread-with-history');
  expect(sentPrompt).toContain("Use this agent session's earlier conversation and tool history");
  expect(outcome.result).toBe('Continued original work');
  expect(session.activeTask?.assessment).toBe('unknown');
});

it('replays only retained turns after undo starts a new Codex thread', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const session = newSession('/example/project', 'auto');
  session.threadId = 'old-thread';
  session.turns = [
    { prompt: 'Keep this request', result: 'Kept answer', at: '2026-01-01' },
    { prompt: 'Remove this request', result: 'Removed answer', at: '2026-01-02' },
  ];
  undoConversationTurn(session);
  let sentPrompt = '';
  let sentThread: string | undefined;
  const runner: AgentRunner = { async run(prompt, _project, _route, threadId) {
    sentPrompt = prompt;
    sentThread = threadId;
    return { threadId: 'new-thread', result: 'done', completed: true };
  } };
  const vex = { choose: async (request: VexRequest) => decision(request, request.options[0]?.id === 'continue' ? 'replace' : request.options[0]?.id === 'single' ? 'single' : '0:high') };
  await new Orchestrator(new PaceStore(dir), runner, vex).turn('Current request', session, config, () => {});
  expect(sentThread).toBeUndefined();
  expect(sentPrompt).toContain('Keep this request');
  expect(sentPrompt).toContain('Kept answer');
  expect(sentPrompt).not.toContain('Remove this request');
  expect(sentPrompt).not.toContain('Removed answer');
  expect(sentPrompt).toContain('Current request');
  expect(session.threadId).toBe('new-thread');
});

it('runs a read-only scout, reroutes after handoff, and sums stage costs', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const calls: { route: Route; mode?: string; prompt: string; id?: string }[] = [];
  const scoutUsage = { input_tokens: 100, cached_input_tokens: 20, cache_write_input_tokens: 10, output_tokens: 5, reasoning_output_tokens: 3 };
  const mainUsage = { input_tokens: 200, cached_input_tokens: 100, cache_write_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 10 };
  const runner: AgentRunner = { async run(prompt, _project, route, id, _progress, _signal, mode) {
    calls.push({ route, mode, prompt, id });
    return mode === 'side'
      ? { result: JSON.stringify({ summary: 'Edit src/a.ts', findings: [{ path: 'src/a.ts', line: 12, finding: 'Parser is defined here', relevance: 'Target for edit' }], nextSteps: ['Update parser'], checks: ['npm test'], risks: [], privateTrace: 'unshared scout history' }), completed: true, usage: scoutUsage }
      : { result: 'done', completed: true, usage: mainUsage };
  } };
  const requests: VexRequest[] = [];
  const vex = { choose: async (request: VexRequest) => {
    requests.push(request);
    if (request.options.some(option => option.id === 'closed')) return decision(request, 'unknown');
    return decision(request, request.options[0]?.id === 'continue' ? 'replace' : request.options[0]?.id === 'single' ? 'scout' : request.context.stageObjective === 'Read-only repository scout' ? '0:low' : '0:high');
  } };
  const session = newSession(dir, 'auto');
  session.threadId = 'existing-main-thread';
  session.turns.push({ prompt: 'We discussed the parser in src/a.ts', result: 'The parser needs an update.', at: new Date().toISOString() });
  const notices: string[] = [];
  const outcome = await new Orchestrator(new PaceStore(dir), runner, vex).turn('Implement feature', session, config, progress => {
    if (progress.kind === 'system') notices.push(progress.text);
  });
  expect(notices).toEqual([
    'Vex chose scout workflow.',
    "Vex routed to Codex/Luna 6 Low",
    "Vex routed to Codex/Sol 6 High",
  ]);
  expect(session.turns.at(-1)?.systemMessages).toEqual(notices);
  expect(calls.map(call => call.mode)).toEqual(['side', 'main']);
  expect(calls.map(call => call.id)).toEqual([undefined, 'existing-main-thread']);
  expect(calls[0]?.prompt).toContain('We discussed the parser in src/a.ts');
  expect(calls[0]?.route).toEqual({ agent: "codex", backend: "acp", model: 'gpt-6-luna', effort: 'low' });
  expect(requests[3]?.options.map(option => option.id)).toEqual(['0:medium', '0:high']);
  expect((requests[3]?.context.availableModels as { id: string }[]).map(model => model.id)).toContain('gpt-6-sol');
  expect(calls[1]?.prompt).toContain('Parser is defined here');
  expect(calls[1]?.prompt).toContain(session.turns.at(-1)!.scoutHandoff!);
  expect(session.turns.at(-1)?.promptTrace?.calls[1]?.assembledPrompt).toBe(calls[1]?.prompt);
  expect(session.turns.at(-1)?.promptTrace?.vex[0]?.request).toBeDefined();
  expect(calls[1]?.prompt).not.toContain('Using the latest user request, recent conversation, and task state');
  expect(calls[1]?.prompt).not.toContain('Retained conversation:');
  expect(calls[1]?.prompt).not.toContain('unshared scout history');
  expect(requests.find(item => item.context.priorStageHandoff)?.context.priorStageHandoff).toContain('src/a.ts');
  expect(requests.find(item => item.context.priorStageHandoff)?.context.priorStageHandoff).not.toContain('unshared scout history');
  expect(outcome.stages[0]?.handoff).toContain('Parser is defined here');
  expect((await new PaceStore(dir).latest(dir))?.turns.at(-1)?.stages?.[0]?.handoff).toContain('Parser is defined here');
  expect(outcome.usage).toMatchObject({ input_tokens: 300, output_tokens: 25 });
  expect(outcome.estimatedCostUsd).toBeCloseTo(outcome.stages[0]!.estimatedCostUsd! + outcome.stages[1]!.estimatedCostUsd!, 12);
  expect(outcome.routing).toHaveLength(4);
});

it('passes scout findings to a terminal artifact plan', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const calls: { prompt: string; mode?: string; threadId?: string }[] = [];
  const usage = { input_tokens: 100, cached_input_tokens: 20, cache_write_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 2 };
  const runner: AgentRunner = { async run(prompt, _project, _route, threadId, _progress, _signal, mode) {
    calls.push({ prompt, mode, threadId });
    if (calls.length === 2) await writePromptPlan(prompt, '# Plan parser migration\n\nScout found parser.\n');
    return { result: calls.length === 1
      ? JSON.stringify({ summary: 'Scout found parser', findings: [], nextSteps: [], checks: [], risks: [] })
      : '# Plan parser migration\n\nScout found parser.\n', threadId: calls.length === 2 ? 'plan-thread' : undefined, completed: true, usage };
  } };
  const requests: VexRequest[] = [];
  const vex = { choose: async (request: VexRequest) => {
    requests.push(request);
    if (request.options.some(option => option.id === 'closed')) return decision(request, 'unknown');
    return decision(request, request.options[0]?.id === 'single' ? 'scout_plan' : request.context.stageObjective === 'Read-only repository scout' ? '0:low' : '1:high');
  } };
  const session = newSession('/example/project', 'auto');
  const outcome = await new Orchestrator(new PaceStore(dir), runner, vex).turn('Implement broad migration', session, config, () => {});
  expect(calls.map(call => call.mode)).toEqual(['side', 'planning']);
  expect(calls[1]?.prompt).toContain('Scout found parser');
  expect(calls[1]?.prompt).toContain('pace-planning');
  expect(calls.map(call => call.threadId)).toEqual([undefined, undefined]);
  expect(requests.find(item => item.context.priorStageHandoff)?.context.priorStageHandoff).toContain('Scout found parser');
  expect(outcome.stages).toHaveLength(2);
  expect(outcome.routing).toHaveLength(3);
  expect(outcome.usage?.input_tokens).toBe(200);
  expect(outcome.estimatedCostUsd).toBeCloseTo(outcome.stages.reduce((sum, stage) => sum + stage.estimatedCostUsd!, 0), 12);
  expect(session.kind).toBe('planning');
  expect(session.threadId).toBe('plan-thread');
  expect(session.plan).toContain('Scout found parser');
  expect(outcome.result).toBe('# Plan parser migration\n\nScout found parser.\n');
  expect(session.turns.at(-1)?.systemMessages?.some(message => message.startsWith('Plan saved: '))).toBe(true);
});

it('starts a fresh main thread from a valid checkpoint and counts turns per thread', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  let session = newSession('/example/project', 'manual');
  session.route = { agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' };
  session.threadId = 'old-thread';
  session.turns = Array.from({ length: 16 }, (_, index) => ({ prompt: `old-${index}`, result: `result-${index}`, at: `turn-${index}` }));
  session.checkpoint = { createdAt: 'now', sourceTurnAt: 'turn-15', threadId: 'old-thread', route: session.route,
    note: { complete: true, goal: 'Finish parser', constraints: [], findings: [], changes: [], checks: [], unfinished: ['Add tests'], questions: [], risks: [] }, durationMs: 10 };
  const calls: { prompt: string; threadId?: string }[] = [];
  const runner: AgentRunner = { async run(prompt, _project, _route, threadId) {
    calls.push({ prompt, threadId });
    return { threadId: threadId ?? 'fresh-thread', result: 'done', completed: true };
  } };
  const store = new PaceStore(dir);
  await store.save(session);
  session = (await store.latest(session.projectPath))!;
  const orchestrator = new Orchestrator(store, runner, singleVex("0:high"));
  const manual = { ...config, routingMode: 'manual' as const };
  await orchestrator.turn('Add tests', session, manual, () => {});
  expect(calls[0]?.threadId).toBeUndefined();
  expect(calls[0]?.prompt).toContain('Finish parser');
  expect(calls[0]?.prompt).not.toContain('old-0');
  expect(session.threadId).toBe('fresh-thread');
  expect(session.threadTurnCount).toBe(1);
  expect(checkpointDue(session)).toBe(false);
  session = (await store.latest(session.projectPath))!;
  await orchestrator.turn('Check results', session, manual, () => {});
  expect(calls[1]?.threadId).toBe('fresh-thread');
  expect(calls[1]?.prompt).not.toContain('Finish parser');
  expect(session.threadTurnCount).toBe(2);
});

it('does not resume the old thread when a fresh run omits its new ID', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const session = newSession('/example/project', 'manual');
  session.route = { agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' };
  session.threadId = 'old-thread';
  session.turns = [{ prompt: 'Original work', result: 'Partial work', at: 'turn-1' }];
  session.checkpoint = { createdAt: 'now', sourceTurnAt: 'turn-1', threadId: 'old-thread', route: session.route,
    note: { complete: true, goal: 'Finish work', constraints: [], findings: [], changes: [], checks: [], unfinished: ['Test'], questions: [], risks: [] }, durationMs: 10 };
  const runner: AgentRunner = { async run(_prompt, _project, _route, threadId) {
    expect(threadId).toBeUndefined();
    return { result: 'done', completed: true };
  } };
  await new Orchestrator(new PaceStore(dir), runner, singleVex("0:high")).turn('Test', session, { ...config, routingMode: 'manual' }, () => {});
  expect(session.threadId).toBeUndefined();
  expect(session.threadTurnCount).toBe(1);
});

it('runs a single agent when Vex cannot choose a workflow', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const runner: AgentRunner = { async run() { return { result: 'Done', completed: true }; } };
  const vex = { choose: async (request: VexRequest) => decision(request, request.options.some(option => option.id === 'clarify') ? 'clarify' : request.options[0]!.id) };
  const outcome = await new Orchestrator(new PaceStore(dir), runner, vex).turn('Something', newSession('/example/project', 'auto'), config, () => {});
  expect(outcome.result).toBe('Done');
  expect(outcome.stages).toHaveLength(1);
  expect(outcome.session.activeTask?.workflow?.shape).toBe('single');
});

it('uses Codex question events for consequential decisions after Vex defaults to single', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  let questionSeen = false;
  const runner: AgentRunner = { async run(_prompt, _project, _route, _thread, progress) {
    await progress({ kind: 'question', id: 'q1', questions: [{ id: 'decision', header: 'Choice', question: 'Which fix?', options: [], isSecret: false }], respond: () => {} });
    return { result: 'Done', completed: true };
  } };
  const vex = { choose: async (request: VexRequest) => decision(request, request.options.some(option => option.id === 'clarify') ? 'clarify' : request.options[0]!.id) };
  const onProgress = (event: Progress) => { if (event.kind === 'question') { questionSeen = true; event.respond({ decision: { answers: ['Fix A'] } }); } };
  const outcome = await new Orchestrator(new PaceStore(dir), runner, vex).turn('Fix it', newSession('/example/project', 'auto'), config, onProgress);
  expect(questionSeen).toBe(true);
  expect(outcome.session.activeTask?.workflow?.shape).toBe('single');
});

it('stops before completion when scout report lacks verifiable findings schema', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  let mainRuns = 0;
  const sidePrompts: string[] = [];
  const runner: AgentRunner = { async run(prompt, _project, _route, _id, _progress, _signal, mode) {
    if (mode === 'side') {
      sidePrompts.push(prompt);
      return { result: JSON.stringify({ summary: 'Found code', files: ['src/a.ts'], checks: [], risks: [] }), completed: true };
    }
    mainRuns++;
    return { result: 'unexpected', completed: true };
  } };
  const vex = { choose: async (request: VexRequest) => decision(request, request.options[0]?.id === 'single' ? 'scout' : request.context.stageObjective === 'Read-only repository scout' ? '0:low' : '0:high') };
  const session = newSession('/example/project', 'auto');
  await expect(new Orchestrator(new PaceStore(dir), runner, vex).turn('Implement feature', session, config, () => {})).rejects.toThrow('Invalid stage handoff');
  expect(mainRuns).toBe(0);
  expect(sidePrompts).toHaveLength(2);
  expect(sidePrompts[1]).toContain('Your previous report was rejected');
  expect(session.turns.at(-1)?.failed).toBe(true);
  expect(session.turns.at(-1)?.stages).toHaveLength(2);
});

it('uses a corrected scout report for the completion stage', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  let sideRuns = 0;
  const runner: AgentRunner = { async run(prompt, _project, _route, _id, _progress, _signal, mode) {
    if (mode === 'side') {
      sideRuns++;
      return { result: sideRuns === 1
        ? JSON.stringify({ summary: 'Found code', files: ['src/a.ts'] })
        : JSON.stringify({ summary: 'Found code', findings: [{ path: 'src/a.ts', finding: 'Parser lives here', relevance: 'Edit target' }], nextSteps: ['Edit parser'], checks: [], risks: [] }), completed: true };
    }
    expect(prompt).toContain('Parser lives here');
    return { result: 'done', completed: true };
  } };
  const vex = { choose: async (request: VexRequest) => decision(request, request.options[0]?.id === 'single' ? 'scout' : request.context.stageObjective === 'Read-only repository scout' ? '0:low' : '0:high') };
  const outcome = await new Orchestrator(new PaceStore(dir), runner, vex).turn('Implement feature', newSession('/example/project', 'auto'), config, () => {});
  expect(sideRuns).toBe(2);
  expect(outcome.stages).toHaveLength(3);
  expect(outcome.stages[1]?.handoff).toContain('Parser lives here');
});

it('stops after a Vex-selected artifact plan', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const calls: { mode?: string; prompt: string; route: Route }[] = [];
  const runner: AgentRunner = { async run(prompt, _project, route, _id, _progress, _signal, mode) {
    calls.push({ prompt, route, mode });
    await writePromptPlan(prompt, '# Parser plan\n\n1. Update src/parser.ts.\n');
    return { result: '# Parser plan\n\n1. Update src/parser.ts.\n', completed: true };
  } };
  const vex = { choose: async (request: VexRequest) => decision(request, request.options[0]?.id === 'single' ? 'plan' : '1:high') };
  const session = newSession('/example/project', 'auto');
  const outcome = await new Orchestrator(new PaceStore(dir), runner, vex).turn('Plan parser changes', session, config, () => {});
  expect(calls.map(call => call.mode)).toEqual(['planning']);
  expect(calls[0]?.prompt).toContain('[PLANNING MODE INSTRUCTION]');
  expect(outcome.stages.map(stage => stage.route)).toEqual([{ agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' }]);
  expect(session.kind).toBe('planning');
  expect(session.plan).toContain('Update src/parser.ts');
  expect(outcome.result).toBe('# Parser plan\n\n1. Update src/parser.ts.\n');
  expect(session.turns.at(-1)?.systemMessages?.some(message => message.startsWith('Plan saved: '))).toBe(true);
  expect((await new PaceStore(dir).latest(session.projectPath))?.kind).toBe('planning');
});

it('keeps explicit plan execution on writable completion routes', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const session = newSession('/example/project', 'auto', 'normal');
  const requests: VexRequest[] = [];
  const calls: { mode?: string; prompt: string }[] = [];
  const runner: AgentRunner = { async run(prompt, _project, _route, _id, _progress, _signal, mode) {
    calls.push({ prompt, mode });
    return { result: 'Implemented', completed: true };
  } };
  const vex = { choose: async (request: VexRequest) => {
    requests.push(request);
    if (request.options.some(option => option.id === 'closed')) return decision(request, 'unknown');
    return decision(request, request.options[0]?.id === 'single' ? 'single' : '0:high');
  } };
  const fullPlan = '# Parser plan\n\n## Implementation steps\n\n1. Update src/parser.ts.\n\n## Verification\n\n- Run npm test.\n';
  const displayPrompt = 'Executing saved plan in a fresh agent session. The plan details are hidden from this chat.';
  const outcome = await new Orchestrator(new PaceStore(dir), runner, vex).turn(
    executePlanPrompt(fullPlan), session, config, () => {}, undefined, true, 'execute_plan', displayPrompt,
  );
  expect(requests[0]?.options.map(option => option.id)).toEqual(['single', 'scout']);
  expect(requests[0]?.constraints).toContain('The user invoked /execute');
  expect(calls.map(call => call.mode)).toEqual(['main']);
  expect(calls[0]?.prompt).toContain(fullPlan);
  expect(calls[0]?.prompt).toContain('cannot access that conversation');
  expect(outcome.result).toBe('Implemented');
  expect(session.turns.at(-1)?.displayPrompt).toBe(displayPrompt);
  expect((await new PaceStore(dir).latest(session.projectPath))?.turns.at(-1)?.displayPrompt).toBe(displayPrompt);
  expect(session.kind).toBe('normal');
});

it('loads an older manual plan-verify workflow as plan only', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const calls: { prompt: string; route: Route; mode?: string }[] = [];
  const runner: AgentRunner = { async run(prompt, _project, route, _id, _progress, _signal, mode) {
    calls.push({ prompt, route, mode });
    await writePromptPlan(prompt, '# Legacy plan\n\nUpdate parser.\n');
    return { result: '# Legacy plan\n\nUpdate parser.\n', completed: true };
  } };
  const session = newSession(dir, 'manual');
  session.manualWorkflow = { shape: 'plan_verify', routes: {
    plan: { agent: "codex", backend: "acp", model: 'gpt-6-luna', effort: 'low' }, final: { agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' },
  } };
  const outcome = await new Orchestrator(new PaceStore(dir), runner, { choose: async () => { throw new Error('Vex should not choose explicit routes'); } }).turn('Plan parser', session, config, () => {});
  expect(calls.map(call => call.mode)).toEqual(['planning']);
  expect(outcome.result).toBe('# Legacy plan\n\nUpdate parser.\n');
  expect(session.turns.at(-1)?.systemMessages?.some(message => message.startsWith('Plan saved: '))).toBe(true);
  expect(outcome.session.plan).toContain('Legacy plan');
  expect(outcome.stages.map(stage => stage.route)).toEqual([{ agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' }]);
});

it('verifies an existing plan in a fresh read-only thread with a stronger route', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const session = newSession('/example/project', 'auto', 'planning');
  session.threadId = 'draft-thread';
  session.plan = '# Draft plan\n\nUpdate parser.\n';
  const originalPlan = session.plan;
  const calls: { prompt: string; route: Route; threadId?: string; mode?: string }[] = [];
  const runner: AgentRunner = { async run(prompt, _project, route, threadId, _progress, _signal, mode) {
    calls.push({ prompt, route, threadId, mode });
    return { result: 'Problem: parser path is wrong. See src/parser.ts:12.', threadId: 'review-thread', completed: true };
  } };
  const requests: VexRequest[] = [];
  const vex = { choose: async (request: VexRequest) => {
    requests.push(request);
    if (request.options.some(option => option.id === 'closed')) return decision(request, 'unknown');
    return decision(request, request.options.at(-1)!.id);
  } };
  const outcome = await new Orchestrator(new PaceStore(dir), runner, vex).turn('Review this plan', session, config, () => {}, undefined, true, 'verify_plan');
  expect(requests.filter(item => item.context.stageObjective)).toHaveLength(1);
  expect(requests[0]?.options.map(option => option.id)).toEqual(['0:low', '1:medium', '1:high']);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ route: { agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' }, mode: 'side', threadId: undefined });
  expect(calls[0]?.prompt).toContain('Independently verify the plan');
  expect(session.threadId).toBe('draft-thread');
  expect(session.plan).toBe(originalPlan);
  expect(session.route).toEqual({ agent: "codex", backend: "acp" });
  expect(outcome.result).toBe('Problem: parser path is wrong. See src/parser.ts:12.');
  expect(session.turns.at(-1)?.systemMessages?.some(message => message.startsWith('Plan saved: '))).toBe(false);
});

it('lets Vex choose effort within a manually selected model', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const requests: VexRequest[] = [];
  const runner: AgentRunner = { async run(_prompt, _project, route) {
    expect(route).toEqual({ agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' });
    return { result: 'done', completed: true };
  } };
  const session = newSession('/example/project', 'manual');
  session.manualWorkflow = { shape: 'single', routes: { final: { agent: 'codex', backend: 'acp', model: 'gpt-6-sol', selection: 'vex' } } };
  const vex = { choose: async (request: VexRequest) => {
    requests.push(request);
    if (request.options.some(option => option.id === 'closed')) return decision(request, 'unknown');
    return decision(request, '0:high');
  } };
  await new Orchestrator(new PaceStore(dir), runner, vex).turn('Work', session, config, () => {});
  expect(requests.filter(item => item.context.stageObjective)).toHaveLength(1);
  expect(requests[0]?.options.map(option => option.id)).toEqual(['0:medium', '0:high']);
});

it('retries invalid decisions once, then exposes error without model fallback', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  let calls = 0;
  const runner: AgentRunner = { async run() { throw new Error('Codex must not run'); } };
  const vex = { choose: async () => { calls++; return { choice: 'invalid' }; } };
  await expect(new Orchestrator(new PaceStore(dir), runner, vex).turn('Work', newSession('/example/project', 'auto'), config, () => {})).rejects.toThrow('Invalid Vex routing decision');
  expect(calls).toBe(2);
});

it('records cancellation during routing and never starts Codex', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const controller = new AbortController();
  let started!: () => void;
  const routingStarted = new Promise<void>(resolve => { started = resolve; });
  const routingReleased = new Promise<void>(() => {});
  const runner: AgentRunner = { async run() { throw new Error('Codex must not run'); } };
  const session = newSession('/example/project', 'auto');
  const store = new PaceStore(dir);
  const vex = { choose: async (request: VexRequest) => {
    started();
    await routingReleased;
    return decision(request, 'single');
  } };
  const turn = new Orchestrator(store, runner, vex).turn('work', session, config, () => {}, controller.signal);
  await routingStarted;
  controller.abort();
  await expect(turn).rejects.toMatchObject({ name: 'AbortError' });
  expect(session.turns.at(-1)).toMatchObject({ prompt: 'work', failed: true });
  expect((await store.latest('/example/project'))?.turns.at(-1)?.failed).toBe(true);
});

it('saves cancellation while Vex is connecting before routing begins', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const controller = new AbortController();
  let started!: () => void;
  const connecting = new Promise<void>(resolve => { started = resolve; });
  const session = newSession('/example/project', 'auto');
  const store = new PaceStore(dir);
  const runner: AgentRunner = { async run() { throw new Error('Codex must not run'); } };
  const vex = {
    async verify() { started(); await new Promise<void>(() => {}); },
    async choose() { throw new Error('Routing must not start'); },
  };
  const turn = new Orchestrator(store, runner, vex).turn('work', session, config, () => {}, controller.signal);
  await connecting;
  controller.abort();
  await expect(turn).rejects.toMatchObject({ name: 'AbortError' });
  expect((await store.latest('/example/project'))?.turns.at(-1)).toMatchObject({
    prompt: 'work', result: 'Turn cancelled by user', failed: true, cancelled: true,
  });
});

it('runs a saved manual route when Vex is unavailable', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const session = newSession('/example/project', 'manual');
  session.route = { agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' };
  const routes: Route[] = [];
  const runner: AgentRunner = { async run(_prompt, _project, route) {
    routes.push(route);
    return { result: 'done', completed: true };
  } };
  const vex = {
    async verify() { throw new Error('Vex offline'); },
    async choose() { throw new Error('Vex offline'); },
  };
  const result = await new Orchestrator(new PaceStore(dir), runner, vex).turn('work', session, config, () => {});
  expect(result.result).toBe('done');
  expect(routes).toEqual([session.route]);
});

it('keeps a manual route when discovery is stale but rejects explicitly disabled models', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const routes: Route[] = [];
  const runner: AgentRunner = { async run(_prompt, _project, route) { routes.push(route); return { result: 'done', completed: true }; } };
  const session = newSession('/example/project', 'manual');
  session.route = { agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' };
  const orchestrator = new Orchestrator(new PaceStore(dir), runner, { choose: async () => { throw new Error('No Vex routing in manual mode'); } });
  await orchestrator.turn('work', session, config, () => {});
  expect(routes).toEqual([session.route]);
  await expect(orchestrator.turn('work', session, { ...config, models: [{ agent: "codex", backend: "acp", model: 'gpt-6-luna', efforts: ['low'] }] }, () => {})).resolves.toMatchObject({ route: session.route });
  expect(routes).toEqual([session.route, session.route]);
  const explicitlyDisabled = { ...config, models: config.models.map(model =>
    model.model === session.route.model ? { ...model, enabled: false } : model) };
  await expect(orchestrator.turn('work', session, explicitlyDisabled, () => {})).rejects.toThrow('explicitly disabled in /models');
  expect(routes).toHaveLength(2);
});

it('saves agent questions and redacts secret answers in the conversation', async () => {
  dir = await mkdtemp(join(tmpdir(), 'pace-test-'));
  const session = newSession(process.cwd(), 'manual');
  session.route = { agent: "codex", backend: "acp", model: 'gpt-6-sol', effort: 'high' };
  const store = new PaceStore(dir);
  const runner: AgentRunner = { async run(_prompt, _project, _route, _threadId, progress) {
    await progress({ kind: 'question', id: 'one', questions: [
      { id: 'scope', header: 'Scope', question: 'Which scope?', options: [], isOther: false, isSecret: false },
      { id: 'token', header: 'Token', question: 'What token?', options: [], isOther: false, isSecret: true },
    ], respond: () => {} });
    return { threadId: 'thread-1', result: 'Done', completed: true };
  } };
  const orchestrator = new Orchestrator(store, runner, { choose: async () => { throw new Error('unexpected routing'); } });
  await orchestrator.turn('Work', session, { ...config, routingMode: 'manual' }, event => {
    if (event.kind === 'question') event.respond({ scope: { answers: ['All'] }, token: { answers: ['secret-value'] } });
  });
  expect((await store.latest(process.cwd()))?.turns.at(-1)?.questions).toEqual([
    { question: 'Which scope?', answer: 'All' },
    { question: '[hidden]', answer: '[hidden]' },
  ]);
});
