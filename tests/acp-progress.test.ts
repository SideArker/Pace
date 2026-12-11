import { expect, it } from 'vitest';
import type { Progress } from '../src/core/agent.js';
import { fixtureRunner, acpRoute } from './acp-fixture.js';
it('keeps message identities, task replacements, tool failures and context while excluding reasoning', async () => {
  const events: Progress[] = [];
  const result = await fixtureRunner('progress').run('Inspect', process.cwd(), acpRoute, undefined, event => { events.push(event); });
  expect(result.result).toBe('Second answer');
  expect(events.filter(event => event.kind === 'tasks')).toEqual([{ kind: 'tasks', items: [{ text: 'Inspect fixture', completed: true }] }, { kind: 'tasks', items: [] }]);
  expect(events).toContainEqual(expect.objectContaining({ kind: 'activity', id: 'command', category: 'command', title: 'Run check', completed: true, outcome: 'failure', detail: 'check failed' }));
  expect(JSON.stringify(events)).not.toContain('PRIVATE_REASONING');
  expect(result.context).toMatchObject({ tokens: 33, windowTokens: 1000 });
});
it('retains streamed partial evidence and native identity when the agent process exits', async () => {
  const events: Progress[] = [];
  await expect(fixtureRunner('progress-exit').run('Inspect', process.cwd(), acpRoute, undefined, event => { events.push(event); })).rejects.toMatchObject({ accounting: { threadId: 'native-session', route: acpRoute, usageComplete: false } });
  expect(events).toContainEqual(expect.objectContaining({ kind: 'message', text: 'Second answer' }));
});

it('emits only completed messages at boundaries without streaming drafts and keeps omitted tool status/detail', async () => {
  const events: Progress[] = [];
  await fixtureRunner('progress').run('Inspect', process.cwd(), acpRoute, undefined, e => { events.push(e); });
  const messages = events.filter(e => e.kind === 'message');
  expect(messages.map(e => e.text)).toEqual(['First answer', 'Second answer']);
  expect(messages.every(e => e.completed === true)).toBe(true);
  expect(events.some(e => e.kind === 'status' && e.text === 'Responding…')).toBe(true);
  const tools: Progress[] = [];
  await fixtureRunner('tool-status').run('Inspect', process.cwd(), acpRoute, undefined, e => { tools.push(e); });
  expect(tools.filter(e => e.kind === 'activity').at(-1)).toMatchObject({ title: 'Check complete', completed: true, outcome: 'success', detail: 'ok' });
});

it('separates anonymous ACP commentary from the response after tool use', async () => {
  const result = await fixtureRunner('anonymous-messages').run('Inspect', process.cwd(), acpRoute, undefined, () => {});
  expect(result.result).toBe('Final answer');
});

it('buffers text until cancellation and flushes the partial message once without streaming', async () => {
  const abort = new AbortController();
  const events: Progress[] = [];
  let sawResponding = false;
  await expect(fixtureRunner('cancel').run('Inspect', process.cwd(), acpRoute, undefined, event => {
    events.push(event);
    if (event.kind === 'status' && event.text === 'Responding…' && !sawResponding) {
      sawResponding = true;
      expect(events.filter(item => item.kind === 'message')).toEqual([]);
      abort.abort();
    }
  }, abort.signal)).rejects.toThrow('cancelled');
  expect(events.filter(item => item.kind === 'message')).toEqual([expect.objectContaining({ kind: 'message', text: 'Started', completed: true })]);
});
