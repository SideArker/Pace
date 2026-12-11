import { expect, it } from 'vitest';
import type { Progress } from '../src/core/agent.js';
import { fixtureRunner, acpRoute } from './acp-fixture.js';
it('keeps message identities, task replacements, tool failures and context while excluding reasoning', async () => {
  const events: Progress[] = [];
  const result = await fixtureRunner('progress').run('Inspect', process.cwd(), acpRoute, undefined, event => { events.push(event); });
  expect(result.result).toBe('First answer\n\nSecond answer');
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
