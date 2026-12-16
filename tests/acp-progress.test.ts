import { expect, it } from 'vitest';
import type { Progress } from '../src/core/agent.js';
import { fixtureRunner, acpRoute } from './acp-fixture.js';
it('keeps message identities, task replacements, tool failures and context with streamed reasoning', async () => {
  const events: Progress[] = [];
  const result = await fixtureRunner('progress').run('Inspect', process.cwd(), acpRoute, undefined, event => { events.push(event); });
  expect(result.result).toBe('Second answer');
  expect(events.filter(event => event.kind === 'tasks')).toEqual([{ kind: 'tasks', items: [{ text: 'Inspect fixture', completed: true, priority: 'medium', status: 'completed' }] }, { kind: 'tasks', items: [] }]);
  expect(events).toContainEqual(expect.objectContaining({ kind: 'activity', id: 'command', category: 'command', title: 'Run check', completed: true, outcome: 'failure', detail: 'check failed' }));
  expect(events).toContainEqual(expect.objectContaining({ kind: 'activity', category: 'thinking', detail: 'PRIVATE_REASONING', completed: true }));
  expect(result.context).toMatchObject({ tokens: 33, windowTokens: 1000 });
});
it('retains streamed partial evidence and native identity when the agent process exits', async () => {
  const events: Progress[] = [];
  await expect(fixtureRunner('progress-exit').run('Inspect', process.cwd(), acpRoute, undefined, event => { events.push(event); })).rejects.toMatchObject({ accounting: { threadId: 'native-session', route: acpRoute, usageComplete: false } });
  expect(events).toContainEqual(expect.objectContaining({ kind: 'message', text: 'Second answer' }));
});

it('streams cumulative messages and completes them at boundaries and keeps omitted tool status/detail', async () => {
  const events: Progress[] = [];
  await fixtureRunner('progress').run('Inspect', process.cwd(), acpRoute, undefined, e => { events.push(e); });
  const messages = events.filter(e => e.kind === 'message');
  expect(messages.filter(e => e.completed).map(e => e.text)).toEqual(['First answer', 'Second answer']);
  expect(messages.filter(e => e.completed === false).map(e => e.text)).toEqual(['First ', 'First answer', 'Second answer']);
  expect(events.some(e => e.kind === 'status' && e.text === 'Responding…')).toBe(true);
  const tools: Progress[] = [];
  await fixtureRunner('tool-status').run('Inspect', process.cwd(), acpRoute, undefined, e => { tools.push(e); });
  expect(tools.filter(e => e.kind === 'activity').at(-1)).toMatchObject({ title: 'Check complete', completed: true, outcome: 'success', detail: 'ok' });
});

it('separates anonymous ACP commentary from the response after tool use', async () => {
  const result = await fixtureRunner('anonymous-messages').run('Inspect', process.cwd(), acpRoute, undefined, () => {});
  expect(result.result).toBe('Final answer');
});

it('streams text before cancellation and settles the partial message once', async () => {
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
  expect(events.filter(item => item.kind === 'message')).toEqual([expect.objectContaining({ text: 'Started', completed: false }), expect.objectContaining({ text: 'Started', completed: true })]);
});

it('preserves ACP kinds across partial and null updates without classifying opaque titles', async () => {
  const events: Progress[] = [];
  await fixtureRunner('tool-kinds').run('Inspect', process.cwd(), acpRoute, undefined, e => { events.push(e); });
  for (const kind of ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']) {
    const activity = events.filter(e => e.kind === 'activity' && e.id === kind).at(-1);
    expect(activity).toMatchObject({ toolKind: kind, title: 'File', completed: true, outcome: 'success' });
  }
  expect(events.find(e => e.kind === 'activity' && e.id === 'late-kind')).toMatchObject({ toolKind: 'other', completed: false });
  expect(events.filter(e => e.kind === 'activity' && e.id === 'late-kind').at(-1)).toMatchObject({ toolKind: 'read', completed: true });
});

it('replaces plans by ID and type, ignores unknown removals and retains other plans', async () => {
  const events: Progress[] = [];
  await fixtureRunner('p0-plans').run('Plan', process.cwd(), acpRoute, undefined, e => { events.push(e); });
  expect(events.filter(e => e.kind === 'tasks').map(e => e.items)).toEqual([
    [{ text: 'First task', completed: false, priority: 'high', status: 'pending' }],
    [{ text: 'First task', completed: false, priority: 'high', status: 'pending' }, { text: 'Second task', completed: true, priority: 'high', status: 'completed' }],
    [{ text: 'Second task', completed: true, priority: 'high', status: 'completed' }],
    [{ text: 'Second task', completed: true, priority: 'high', status: 'completed' }],
    [{ text: 'Second task', completed: true, priority: 'high', status: 'completed' }], [],
  ]);
  expect(events.filter(e => e.kind === 'activity')).toMatchObject([
    { id: 'plan:first', detail: '# Plan\nFull plan', completed: false },
    { id: 'plan:first', detail: '# Plan\nRevised plan', completed: false },
    { id: 'plan:first', title: 'Plan removed', detail: '', completed: true },
  ]);
});

it('applies replayed task, context and tool state without replaying messages or reasoning', async () => {
  const events: Progress[] = [];
  const result = await fixtureRunner('p0-replay').run('Continue', process.cwd(), acpRoute, 'saved', e => { events.push(e); });
  expect(result.context).toMatchObject({ tokens: 999, windowTokens: 1000 });
  expect(result.result).toBe('Live answer');
  expect(JSON.stringify(events)).not.toMatch(/OLD REPLAY|OLD THOUGHT/);
  expect(events.filter(e => e.kind === 'tasks')).toMatchObject([{ items: [{ text: 'Old task' }, { text: 'Restored task' }] }]);
  expect(events.filter(e => e.kind === 'activity')).toMatchObject([{ id: 'restored-tool', title: 'Restored edit', category: 'files', detail: expect.stringContaining('+new'), completed: true }]);
});

it('renders diffs in both tool reports and preserves them across status-only updates', async () => {
  const events: Progress[] = [];
  await fixtureRunner('p0-diffs').run('Edit', process.cwd(), acpRoute, undefined, e => { events.push(e); });
  const edits = events.filter(e => e.kind === 'activity');
  expect(edits[0]).toMatchObject({ detail: expect.stringContaining('-old\n+new'), completed: false });
  expect(edits[1]).toMatchObject({ detail: expect.stringContaining('Updated file\n--- /test.txt') });
  expect(edits[1]).toMatchObject({ detail: expect.stringContaining('--- /dev/null\n+++ /new.txt') });
  expect(edits[2]).toMatchObject({ detail: edits[1]!.detail, completed: true });
});

it('publishes the empty task snapshot after all replayed plans were removed', async () => {
  const events: Progress[] = [];
  await fixtureRunner('p0-replay-clear').run('Continue', process.cwd(), acpRoute, 'saved', e => { events.push(e); });
  expect(events.filter(e => e.kind === 'tasks')).toEqual([{ kind: 'tasks', items: [] }]);
});

it.each(['p0-thought', 'p0-thought-exit', 'p0-thought-cancel'])('streams and settles reasoning on %s without using it as the answer', async scenario => {
  const events: Progress[] = [];
  const abort = new AbortController();
  const run = fixtureRunner(scenario).run('Think', process.cwd(), acpRoute, undefined, e => {
    events.push(e);
    if (scenario === 'p0-thought-cancel' && e.kind === 'activity' && !e.completed) abort.abort();
  }, abort.signal);
  if (scenario === 'p0-thought') expect((await run).result).toBe('');
  else await expect(run).rejects.toThrow();
  const thoughts = events.filter(e => e.kind === 'activity');
  expect(thoughts.map(e => e.detail)).toEqual(['Checking ', 'Checking the repository', 'Checking the repository']);
  expect(thoughts.map(e => e.completed)).toEqual([false, false, true]);
  expect(new Set(thoughts.map(e => e.id)).size).toBe(1);
  expect(events.filter(e => e.kind === 'message')).toEqual([]);
});
