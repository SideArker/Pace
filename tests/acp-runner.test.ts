import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AcpRunner, acpUsage } from '../src/integrations/acp-runner.js';
import { AgentRunError, type Progress } from '../src/core/agent.js';
import { reserveAcpWorker } from '../src/integrations/acp-process.js';
const route = { agent: 'codex', backend: 'acp', model: 'same-model' };
const fixture = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
function runner(scenario = 'normal', timeout = 1000) {
  return new AcpRunner('codex', () => spawn(process.execPath, [fixture, scenario], { stdio: ['pipe', 'pipe', 'pipe'] }), timeout, timeout);
}
it('separates repeated replay from live text, tasks, usage and late updates', async () => {
  for (let i = 0; i < 2; i++) {
    const events: Progress[] = [];
    const result = await runner().run('Continue', process.cwd(), route, 'saved-native-id', event => { events.push(event); });
    expect(result).toMatchObject({ result: 'Fresh answer', threadId: 'saved-native-id', agentSession: { agent: 'codex', backend: 'acp', id: 'saved-native-id' }, usageComplete: true, context: { tokens: 33 } });
    expect(result.usage).toEqual({ input_tokens: 33, cached_input_tokens: 20, cache_write_input_tokens: 3, output_tokens: 8, reasoning_output_tokens: 5 });
    expect(events.filter(e => e.kind === 'tasks')).toEqual([]);
    expect(JSON.stringify(events)).not.toMatch(/OLD REPLAY|Old task|LATE|999/);
    expect(events.filter(e => e.kind === 'message').at(-1)).toMatchObject({ text: 'Fresh answer' });
  }
});
it('returns exact native permission IDs, including rejection, and never expands legacy accept', async () => {
  for (const decision of [{ outcome: 'selected' as const, optionId: 'no-native' }, 'accept' as const]) {
    const result = await runner('permission').run('Run', process.cwd(), route, undefined, e => { if (e.kind === 'approval') e.respond(decision); });
    expect(JSON.parse(result.result)).toEqual({ outcome: typeof decision === 'string' ? { outcome: 'cancelled' } : decision });
  }
});
it('handles free text questions and resolves their UI lifecycle', async () => {
  const events: Progress[] = [];
  const result = await runner('question').run('Ask', process.cwd(), route, undefined, e => { events.push(e); if (e.kind === 'question') e.respond({ color: { answers: ['Blue'] } }); });
  expect(JSON.parse(result.result)).toEqual({ action: 'accept', content: { color: 'Blue' } });
  expect(events.some(e => e.kind === 'questionResolved')).toBe(true);
  expect(result.usageComplete).toBe(false);
});
it.each(['timeout', 'malformed', 'exit'])('bounds protocol failure: %s', async scenario => {
  await expect(runner(scenario, 100).run('Hello', process.cwd(), route, undefined, () => {})).rejects.toBeInstanceOf(AgentRunError);
});
it.each(['load-cancel', 'cancel'])('cancels during %s without replay or completed accounting', async scenario => {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 100);
  const events: Progress[] = [];
  try { await expect(runner(scenario).run('Hello', process.cwd(), route, scenario === 'load-cancel' ? 'old' : undefined, e => { events.push(e); }, abort.signal)).rejects.toMatchObject({ accounting: { usageComplete: false } }); }
  finally { clearTimeout(timer); }
  expect(JSON.stringify(events)).not.toContain('OLD REPLAY');
});
it('keeps steering queued on the idle race instead of starting another turn', async () => {
  const abort = new AbortController();
  let steer: Promise<void> | undefined;
  await expect(runner('steer').run('Hello', process.cwd(), route, undefined, e => {
    if (e.kind === 'steering') steer = e.steer!('More').then(() => { throw new Error('Unexpected injection'); }, error => { expect(String(error)).toContain('remains queued'); abort.abort(); });
  }, abort.signal)).rejects.toThrow();
  await steer;
});
it('requires native mode IDs and confirms compaction only from lifecycle events', async () => {
  await expect(runner().run('Hello', process.cwd(), { ...route, settings: { modeId: 'invented' } }, undefined, () => {})).rejects.toThrow('mode is unavailable');
  expect(await runner().compact('saved', process.cwd(), route, () => {})).toMatchObject({ outcome: 'completed' });
  await expect(new AcpRunner('agy').compact('saved', process.cwd(), { ...route, agent: 'agy' }, () => {})).rejects.toThrow('unconfirmed');
});
it('bounds concurrent workers and releases capacity exactly once', () => {
  const releases = Array.from({ length: 4 }, () => reserveAcpWorker());
  expect(() => reserveAcpWorker()).toThrow('limit');
  releases.forEach(release => { release(); release(); });
  reserveAcpWorker()();
});
it('rejects invalid billing and keeps null usage unknown', () => {
  expect(acpUsage(null)).toBeUndefined();
  expect(acpUsage({ inputTokens: -1 })).toBeUndefined();
});
