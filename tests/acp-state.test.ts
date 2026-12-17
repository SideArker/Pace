import { expect, it } from 'vitest';
import { applyAcpState, newAcpState } from '../src/integrations/acp-state.js';
import { acpContentText } from '../src/integrations/acp-content.js';
import type { Progress } from '../src/core/agent.js';
import { acpRoute, fixtureRunner } from './acp-fixture.js';

it('buffers notifications before session/new returns its ID', async () => {
  const events: Progress[] = [];
  await fixtureRunner('p1-initial').run('Start', process.cwd(), acpRoute, undefined, e => { events.push(e); });
  const state = events.filter(e => e.kind === 'acpState').at(-1);
  expect(state?.state.info?.title).toBe('Initial title');
  expect(state?.state.info?._meta).toEqual({ custom: 1 });
  expect(events).toContainEqual(expect.objectContaining({ kind: 'activity', category: 'thinking', detail: 'Initial thought' }));
  expect(state?.state.commands).toMatchObject([{ name: 'review', input: { hint: '<path>' } }]);
  expect(events).toContainEqual({ kind: 'tasks', items: [{ text: 'Initial plan', completed: false, priority: 'high', status: 'pending' }] });
});

it('retains state, tool payloads, multimodal output and isolated subagent traffic', async () => {
  const events: Progress[] = [];
  const result = await fixtureRunner('p1-events').run('Start', process.cwd(), acpRoute, undefined, e => { events.push(e); });
  const state = events.filter(e => e.kind === 'acpState' && e.sessionId === 'native-session').at(-1)!.state;
  expect(state.configOptions?.[0]?.currentValue).toBe('new-model');
  expect(state.currentModeId).toBe('read-only');
  expect(state.commands).toEqual([]);
  expect(state.info).toMatchObject({ title: null, updatedAt: '2026-12-16T00:00:00Z' });
  expect(state.compactions.c).toMatchObject({ status: 'completed', summary: [{ text: 'First' }, { text: ' second' }] });
  expect(state.compactions.failed?.error).toBe('Compaction failed');
  expect(state.compactions.cancelled?.summary).toBeNull();
  expect(state.cursors.cursor).toMatchObject({ anchor: { type: 'agent_message', messageId: 'answer', position: 'after' } });
  expect(events).toContainEqual(expect.objectContaining({ kind: 'system', intent: 'diagnostic', durability: 'durable', text: 'ACP unknown elicitation: elicitation/complete' }));
  expect(events.filter(e => e.kind === 'userMessage' && e.id === 'user').at(-1)).toMatchObject({ text: 'User message' });
  expect(state.subagents.child).toMatchObject({ title: 'Researcher', description: null });
  expect(state.messages.communication).toMatchObject({ recipientSessionId: 'child', content: [{ text: 'Please inspect' }, { text: ' this' }] });
  const tool = events.filter(e => e.kind === 'activity' && e.id === 'cmd').at(-1);
  expect(tool).toMatchObject({ data: { name: 'shell', rawInput: { command: 'pwd' }, rawOutput: { exitCode: 0 }, locations: [{ path: '/test.txt', line: 3 }] }, detail: expect.stringContaining('Terminal: terminal') });
  expect(result.result).not.toContain('Child answer');
  expect(result.result).toContain('[Image: image/png]');
  expect(result.result).toContain('[Audio: audio/wav]');
  expect(events.filter(e => e.kind === 'message').at(-1)).toMatchObject({ content: [{ type: 'image', data: 'aGVsbG8=' }, { type: 'audio' }, { type: 'resource_link' }] });
  expect(events).toContainEqual(expect.objectContaining({ kind: 'activity', id: 'child:agent_message_chunk:answer', detail: 'Child answer' }));
  expect(events).toContainEqual(expect.objectContaining({ kind: 'system', intent: 'auth', durability: 'transient', text: 'Agent authentication: unknown' }));
  expect(events).toContainEqual(expect.objectContaining({ kind: 'system', intent: 'diagnostic', durability: 'durable', text: 'ACP unsupported: _future_event' }));
  expect(events).toContainEqual(expect.objectContaining({ kind: 'system', intent: 'diagnostic', durability: 'durable', text: 'ACP unsupported: _custom/notification' }));
  expect(JSON.stringify(events)).not.toContain('DO_NOT_LOG');
});

it('patches omitted fields, replaces arrays and clears nullable fields', () => {
  const state = newAcpState();
  applyAcpState(state, { sessionUpdate: 'session_message_chunk', messageId: 'm', content: { type: 'text', text: 'old' } });
  applyAcpState(state, { sessionUpdate: 'session_message', messageId: 'm', senderSessionId: 'sender' });
  expect(state.messages.m?.content).toHaveLength(1);
  applyAcpState(state, { sessionUpdate: 'session_message', messageId: 'm', content: [], senderSessionId: null });
  expect(state.messages.m).toMatchObject({ content: [], senderSessionId: null });
  expect(acpContentText({ type: 'resource', resource: { uri: 'file:///a', text: 'Embedded text' } })).toBe('file:///a\nEmbedded text');
});

it('checks advertised ACP auth status before creating a session', async () => {
  await expect(fixtureRunner('p1-auth-required').run('Start', process.cwd(), acpRoute, undefined, () => {})).rejects.toThrow('authentication required');
  expect((await fixtureRunner('p1-auth-ready').run('Start', process.cwd(), acpRoute, undefined, () => {})).completed).toBe(true);
});

it.each(['failed', 'cancelled'])('returns the explicit %s compaction outcome', async status => {
  expect(await fixtureRunner(`p1-compact-${status}`).compact('saved', process.cwd(), acpRoute, () => {})).toMatchObject({ outcome: status, error: 'Native lifecycle outcome' });
});

it('sends capability-gated audio and resource links in the current main prompt', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'pace-acp-audio-'));
  try {
    const path = join(root, 'sample.wav'); await writeFile(path, 'audio fixture');
    const prompt = `Inspect [Pace audio: ${path}] [Pace resource: file:///test.txt]`;
    await expect(fixtureRunner('echo').run(prompt, root, acpRoute, undefined, () => {})).rejects.toThrow('does not support audio');
    const result = await fixtureRunner('echo-audio').run(prompt, root, acpRoute, undefined, () => {});
    expect(JSON.parse(result.result).prompt).toMatchObject([{ type: 'text' }, { type: 'audio', mimeType: 'audio/wav', data: Buffer.from('audio fixture').toString('base64') }, { type: 'resource_link', uri: 'file:///test.txt' }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('routes child permission requests with their native options, payload and working directory', async () => {
  const events: Progress[] = [];
  const result = await fixtureRunner('p1-child-permission').run('Work', process.cwd(), acpRoute, undefined, e => {
    events.push(e);
    if (e.kind === 'approval') {
      expect(e.cwd).toBe('/child-workspace');
      expect(e.toolCall).toMatchObject({ rawInput: { command: 'pwd' } });
      e.respond({ outcome: 'selected', optionId: 'once-native' });
    }
  });
  expect(JSON.parse(result.result)).toMatchObject({ outcome: { outcome: 'selected', optionId: 'once-native' } });
  expect(events).toContainEqual(expect.objectContaining({ kind: 'activity', id: 'child:tool:cmd', data: expect.objectContaining({ rawInput: { command: 'pwd' } }) }));
});

it('replaces compaction summary snapshots and explicitly clears its nullable fields', () => {
  const state = newAcpState();
  applyAcpState(state, { sessionUpdate: 'compaction_update', compactionId: 'c', status: 'failed', summary: [{ type: 'text', text: 'Old' }], error: 'Old error' });
  applyAcpState(state, { sessionUpdate: 'compaction_update', compactionId: 'c', status: 'in_progress', summary: [{ type: 'text', text: 'Replacement' }], error: null });
  expect(state.compactions.c).toMatchObject({ summary: [{ text: 'Replacement' }], error: null });
  applyAcpState(state, { sessionUpdate: 'compaction_update', compactionId: 'c', status: 'completed', summary: [] });
  expect(state.compactions.c?.summary).toEqual([]);
});
