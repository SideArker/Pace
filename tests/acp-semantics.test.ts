import { expect, it } from 'vitest';
import type { Progress } from '../src/core/agent.js';
import { fixtureRunner, acpRoute } from './acp-fixture.js';
import { mergeTool } from '../src/integrations/acp-semantics.js';
import { newAcpState, applyAcpState, acpSummary } from '../src/integrations/acp-state.js';

it('distinguishes omitted fields, nullable no-ops, empty arrays and raw JSON null', () => {
  const prior = { toolCallId: 't', name: 'name', title: 'title', content: [{ type: 'content' as const, content: { type: 'text' as const, text: 'old' } }], rawOutput: { value: 1 } };
  expect(mergeTool(prior, { toolCallId: 't', name: null, title: null, content: null })).toEqual(prior);
  expect(mergeTool(prior, { toolCallId: 't', content: [], rawOutput: null })).toMatchObject({ content: [], rawOutput: null });
});
it('assembles interleaved session messages and honors replacement and null clears', () => {
  const state = newAcpState();
  for (const [messageId, text] of [['a', 'Hello '], ['b', 'Other'], ['a', 'world']]) applyAcpState(state, { sessionUpdate: 'session_message_chunk', messageId: messageId!, content: { type: 'text', text: text! } });
  expect(acpSummary(state.messages.a?.content)).toBe('Hello world');
  applyAcpState(state, { sessionUpdate: 'session_message', messageId: 'a', content: null });
  expect(acpSummary(state.messages.a?.content)).toBe('');
  expect(acpSummary(state.messages.b?.content)).toBe('Other');
});
it('shares tool semantics, preserves lifecycle, message boundaries, effective config, cost and P2 metadata', async () => {
  const events: Progress[] = [];
  const result = await fixtureRunner('p12-events').run('Work', process.cwd(), acpRoute, undefined, e => { events.push(e); });
  const tools = events.filter(e => e.kind === 'activity' && ['same', 'child:tool:same'].includes(e.id));
  for (const id of ['same', 'child:tool:same']) {
    const group = tools.filter(e => e.id === id);
    expect(group[1]).toMatchObject({ category: 'command', toolKind: 'execute', data: { name: 'shell', title: 'Run', rawOutput: null }, completed: true, detail: expect.stringContaining('Before') });
    expect(group[2]).toMatchObject({ data: { content: [] }, detail: expect.not.stringContaining('Before') });
  }
  const child = events.filter(e => e.kind === 'activity' && e.id.startsWith('subagent:'));
  expect(child.map(e => e.completed)).toEqual([false, true, false, false, false]);
  expect(child[2]?.id).not.toBe(child[1]?.id);
  expect(events.filter(e => e.kind === 'activity' && e.id.includes(':agent_message_chunk:')).map(e => e.detail)).toEqual(['A', 'B', 'C']);
  expect(events.filter(e => e.kind === 'activity' && e.id.endsWith(':communication:one')).at(-1)).toMatchObject({ detail: 'Hello world!' });
  expect(result.route?.model).toBe('changed-model');
  expect(result.context).toMatchObject({ model: 'changed-model', cost: { amount: 1.25, currency: 'USD' } });
  expect(events).toContainEqual(expect.objectContaining({ kind: 'system', severity: 'warning', text: '[warning] Notice', intent: 'notice', durability: 'durable' }));
  expect(events.find(e => e.kind === 'auth')).toMatchObject({ accounts: [{ label: 'Provider', active: true, email: 'PRIVATE_ACCOUNT' }] });
  expect(events.filter(e => e.kind === 'userMessage').map(e => e.text)).toEqual(['First ', 'First user', 'Second user']);
  expect(events.filter(e => e.kind === 'tasks').at(-1)).toMatchObject({ items: [{ priority: 'high', status: 'in_progress' }, { priority: 'low', status: 'pending' }] });
});
it.each(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'])('distinguishes stopReason %s', async reason => {
  const run = fixtureRunner(`p12-stop-${reason}`).run('Work', process.cwd(), acpRoute, undefined, () => {});
  if (reason === 'end_turn') expect(await run).toMatchObject({ completed: true, stopReason: reason });
  else await expect(run).rejects.toMatchObject({ accounting: { stopReason: reason } });
});
it.each([true, false])('sets native boolean %s with a JSON boolean', async flag => {
  const result = await fixtureRunner('p12-boolean').run('Work', process.cwd(), { ...acpRoute, settings: { options: { flag } } }, undefined, () => {});
  expect(JSON.parse(result.result)).toContainEqual(expect.objectContaining({ configId: 'flag', value: flag }));
});
it.each(['p12-url', 'p12-setup-url'])('correlates URL completion with the active elicitation in %s', async scenario => {
  const events: Progress[] = [];
  await fixtureRunner(scenario).run('Work', process.cwd(), acpRoute, undefined, e => { events.push(e); if (e.kind === 'question') e.respond({ open: { answers: ['Continue'] } }); });
  const question = events.find(e => e.kind === 'question')!;
  expect(events).toContainEqual({ kind: 'questionResolved', id: question.id });
  expect(events).toContainEqual(expect.objectContaining({ kind: 'activity', id: question.id, title: 'Elicitation completed', completed: true }));
});

it('publishes boolean catalog choices and keeps dedicated model/effort fields out of generic settings', async () => {
  const { configValues } = await import('../src/integrations/acp-runner.js');
  const { effectiveRoute } = await import('../src/integrations/acp-semantics.js');
  expect(configValues({ id: 'flag', name: 'Flag', type: 'boolean', currentValue: false }).map(o => o.value)).toEqual(['true', 'false']);
  const route = effectiveRoute(acpRoute, [{ id: 'model', name: 'Model', type: 'select', currentValue: 'new', options: [] }, { id: 'flag', name: 'Flag', type: 'boolean', currentValue: false }]);
  expect(route.settings?.options).toEqual({ flag: false });
});

it.each([
  { scenario: 'question-agy-note', note: ['Compact header'], expected: { layout: 'adaptive', other: 'Compact header', extra: 'Separate answer' } },
  { scenario: 'question-agy-note-empty', note: [], expected: { layout: 'adaptive', extra: 'Separate answer' } },
])('groups AGY companion note and submits one elicitation response (%s)', async ({ scenario, note, expected }) => {
  const seenQuestions: import('../src/core/agent.js').UserQuestion[] = [];
  const result = await fixtureRunner(scenario).run('Work', process.cwd(), acpRoute, undefined, e => {
    if (e.kind === 'question') {
      seenQuestions.push(...e.questions);
      e.respond({
        layout: { answers: ['adaptive'] },
        other: { answers: note },
        extra: { answers: ['Separate answer'] },
      });
    }
  });
  expect(seenQuestions.map(q => q.id)).toEqual(['layout', 'extra']);
  expect(seenQuestions[0]?.noteField?.id).toBe('other');
  expect(seenQuestions[1]?.noteField).toBeUndefined();
  expect(JSON.parse(result.result)).toEqual({ action: 'accept', content: expected });
});

it('keeps an ACP observed current mode separate from explicit route settings', async () => {
  const { effectiveRoute } = await import('../src/integrations/acp-semantics.js');
  expect(effectiveRoute(acpRoute, []).settings?.modeId).toBeUndefined();
  const explicit = { ...acpRoute, settings: { modeId: 'explicit-mode' } };
  expect(effectiveRoute(explicit, []).settings?.modeId).toBe('explicit-mode');
});
