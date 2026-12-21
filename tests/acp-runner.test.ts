import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpRunner, acpUsage } from '../src/integrations/acp-runner.js';
import { AgentRunError, type Progress } from '../src/core/agent.js';
import { candidateMemory } from '../src/core/memory/config.js';
import { reserveAcpWorker } from '../src/integrations/acp-process.js';
const route = { agent: 'codex', backend: 'acp', model: 'same-model' };
const fixture = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
function runner(scenario = 'normal', timeout = 1000, sessionName?: string) {
  return new AcpRunner('codex', () => spawn(process.execPath, [fixture, scenario, ...(sessionName ? [sessionName] : [])], { stdio: ['pipe', 'pipe', 'pipe'] }), timeout);
}
it('separates repeated replay from live text, tasks, usage and late updates', async () => {
  for (let i = 0; i < 2; i++) {
    const events: Progress[] = [];
    const result = await runner().run('Continue', process.cwd(), route, 'saved-native-id', event => { events.push(event); });
    expect(result).toMatchObject({ result: 'Fresh answer', threadId: 'saved-native-id', agentSession: { agent: 'codex', backend: 'acp', id: 'saved-native-id' }, usageComplete: true, context: { tokens: 33 } });
    expect(result.usage).toEqual({ input_tokens: 33, cached_input_tokens: 20, cache_write_input_tokens: 3, output_tokens: 8, reasoning_output_tokens: 5 });
    expect(events.filter(e => e.kind === 'tasks')).toEqual([{ kind: 'tasks', items: [{ text: 'Old task', completed: true, priority: 'medium', status: 'completed' }] }]);
    expect(JSON.stringify(events.filter(e => e.kind !== "acpState" && e.kind !== "process"))).not.toMatch(/OLD REPLAY|LATE|999/);
    expect(events.filter(e => e.kind === 'message').at(-1)).toMatchObject({ text: 'Fresh answer' });
  }
});
it('returns exact native permission IDs, including rejection, and never expands legacy accept', async () => {
  for (const decision of [{ outcome: 'selected' as const, optionId: 'no-native' }, 'accept' as const]) {
    const result = await runner('permission').run('Run', process.cwd(), route, undefined, e => {
      if (e.kind === 'approval') {
        expect(e.reason).toContain('"command": "pwd"');
        expect(e.reason).toContain('Operation: Run command');
        e.respond(decision);
      }
    });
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
it('applies the effective native permission mode before sending the prompt', async () => {
  const global = await runner('echo-mode').run('Hello', process.cwd(), route, undefined, () => {}, undefined, 'main', undefined, 'request-approval');
  expect(JSON.parse(global.result).mode).toBe('read-only');
  expect(global.route?.settings?.modeId).toBeUndefined();
  const acpOverride = await runner('echo-mode').run('Hello', process.cwd(), route, undefined, () => {}, undefined, 'main', undefined, 'request-approval', undefined, undefined, { byAgent: { codex: 'workspace-write' } });
  expect(JSON.parse(acpOverride.result).mode).toBe('workspace-write');
  expect(acpOverride.route?.settings?.modeId).toBeUndefined();
  const modelOverride = await runner('echo-mode').run('Hello', process.cwd(), { ...route, settings: { modeId: 'agent-full-access' } }, undefined, () => {}, undefined, 'main', undefined, 'request-approval', undefined, undefined, { byAgent: { codex: 'workspace-write' } });
  expect(JSON.parse(modelOverride.result).mode).toBe('agent-full-access');
  expect(modelOverride.route?.settings?.modeId).toBe('agent-full-access');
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

it('awaits concurrent AGY steering and marks its multi-prompt accounting incomplete', async () => {
  const agent = new AcpRunner('agy', () => spawn(process.execPath, [fixture, 'agy-steer'], { stdio: ['pipe', 'pipe', 'pipe'] }), 1000);
  let delivered: Promise<void> | undefined;
  const result = await agent.run('Hello', process.cwd(), { ...route, agent: 'agy' }, undefined, event => { if (event.kind === 'steering') delivered = event.steer!('More'); });
  await delivered;
  expect(result.result).toContain('steered'); expect(result.usageComplete).toBe(false); expect(result.usage).toBeUndefined(); expect(result.knownUsage?.input_tokens).toBe(33);
});

it('attaches current-turn images in main mode and rejects unsupported image input', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pace-acp-img-'));
  try {
    const img = join(dir, 'sample.png');
    await writeFile(img, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const main = await runner('images').run(`Inspect [Pace image: ${img}]`, dir, route, undefined, () => {}, undefined, 'main');
    expect(main.result).toBe('Fresh ["text","image"]');
    const side = await runner('images').run(`Inspect [Pace image: ${img}]`, dir, route, undefined, () => {}, undefined, 'side');
    expect(side.result).toBe('Fresh ["text"]');
    await expect(runner('no-images').run(`Inspect [Pace image: ${img}]`, dir, route, undefined, () => {}, undefined, 'main')).rejects.toThrow('does not support image input');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('isolates parallel ACP conversations when cancelling one turn', async () => {
  const abortA = new AbortController();
  const timer = setTimeout(() => abortA.abort(), 50);
  try {
    const [outcomeA, outcomeB] = await Promise.allSettled([
      runner('slow', 2000, 'session-a').run('Work A', process.cwd(), route, undefined, () => {}, abortA.signal),
      runner('slow', 2000, 'session-b').run('Work B', process.cwd(), route, undefined, () => {}),
    ]);
    expect(outcomeA.status).toBe('rejected');
    expect(outcomeB).toMatchObject({ status: 'fulfilled', value: { result: 'Slow session-b', threadId: 'session-b', completed: true } });
  } finally { clearTimeout(timer); }
});

it('wires attempt-scoped HTTP memory MCP when supported and degrades cleanly otherwise', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pace-acp-mem-'));
  try {
    const config = await candidateMemory(dir, join(dir, 'data'), '/bin/true', join(dir, 'base'));
    const scope = { config, baseDir: join(dir, 'base'), sessionId: '11111111-1111-4111-8111-111111111111', taskId: 'task-1', attemptId: '22222222-2222-4222-8222-222222222222', role: 'main' as const, startedAt: new Date().toISOString() };
    const wired = await runner('mcp', 3000).run('Use memory', dir, route, undefined, () => {}, undefined, 'main', undefined, undefined, undefined, { scope });
    expect(JSON.parse(wired.result)).toEqual({ serverName: 'pace_memory', tools: ['pace_memory'] });
    const events: Progress[] = [];
    const degraded = await runner('normal').run('Continue without HTTP MCP', dir, route, undefined, e => { events.push(e); }, undefined, 'main', undefined, undefined, undefined, { scope });
    expect(degraded.completed).toBe(true);
    expect(events.some(e => e.kind === 'system' && e.text.includes('does not expose HTTP MCP'))).toBe(true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('preserves form context, field text, optionality and titled enum values', async () => {
  const result = await runner('question-schema').run('Ask', process.cwd(), route, undefined, e => {
    if (e.kind !== 'question') return;
    expect(e.message).toBe('Choose how to proceed');
    expect(e.questions[0]).toMatchObject({ question: 'Which strategy?', description: 'Consider review time', required: true, isOther: false, options: [{ label: 'Small change', value: 'small', description: 'One package' }, { label: 'Everything', value: 'all', description: '' }] });
    expect(e.questions[1]).toMatchObject({ required: false });
    e.respond({ strategy: { answers: ['small'] }, note: { answers: [] }, count: { answers: ['2'] }, enabled: { answers: ['false'] }, files: { answers: ['src', 'tests'] } });
  });
  expect(JSON.parse(result.result)).toEqual({ action: 'accept', content: { strategy: 'small', count: 2, enabled: false, files: ['src', 'tests'] } });
});

it.each([
  [{ color: { answers: [] } }, { action: 'accept', content: {} }],
  [{}, { action: 'cancel' }],
])('distinguishes an accepted empty optional form from cancellation', async (answers, expected) => {
  const result = await runner('question-optional').run('Ask', process.cwd(), route, undefined, e => { if (e.kind === 'question') e.respond(answers); });
  expect(JSON.parse(result.result)).toEqual(expected);
});

it('maps Codex ACP header/question/secret metadata and untitled enum options', async () => {
  const result = await runner('question-codex').run('Ask', process.cwd(), route, undefined, e => {
    if (e.kind !== 'question') return;
    expect(e.questions[0]).toMatchObject({
      id: 'scope', header: 'Scope', question: 'Which files should I update?',
      description: undefined, isSecret: true, options: [{ label: 'All files', value: 'all', description: '' }],
    });
    expect(e.questions[1]).toMatchObject({
      id: 'mode', header: 'Pick mode', question: 'Pick mode',
      options: [{ label: 'fast', value: 'fast', description: '' }, { label: 'full', value: 'full', description: '' }],
    });
    e.respond({ scope: { answers: ['all'] }, mode: { answers: ['fast'] } });
  });
  expect(JSON.parse(result.result)).toEqual({ action: 'accept', content: { scope: 'all', mode: 'fast' } });
});
