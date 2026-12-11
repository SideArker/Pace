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

it('settles messages at boundaries and keeps omitted tool status/detail', async () => {
  const events: Progress[] = [];
  await fixtureRunner('progress').run('Inspect', process.cwd(), acpRoute, undefined, e => { events.push(e); });
  const messages = events.filter(e => e.kind === 'message');
  expect(messages.filter(e => e.completed).map(e => e.text)).toEqual(['First answer', 'Second answer']);
  expect(messages.filter(e => e.completed === false).length).toBeGreaterThan(0);
  expect(messages.at(-1)).toMatchObject({ text: 'Second answer', completed: true });
  const tools: Progress[] = [];
  await fixtureRunner('tool-status').run('Inspect', process.cwd(), acpRoute, undefined, e => { tools.push(e); });
  expect(tools.filter(e => e.kind === 'activity').at(-1)).toMatchObject({ title: 'Check complete', completed: true, outcome: 'success', detail: 'ok' });
});

it('separates anonymous ACP commentary from the response after tool use', async () => {
  const result = await fixtureRunner('anonymous-messages').run('Inspect', process.cwd(), acpRoute, undefined, () => {});
  expect(result.result).toBe('Final answer');
});
