import { expect, it } from 'vitest';
import { controlRequest, assessmentRequest } from '../src/core/vex/requests.js';
import { newSession } from '../src/core/sessions.js';
import { loadRoutingPrompts, DEFAULT_ROUTING_PROMPTS } from '../src/core/routing/routing-prompts.js';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
it('excludes aside and verifier evidence before limiting main control and assessment, even without sideAnswers', () => {
  const session = newSession('/project', 'auto'); session.activeTask = { id: 'task', originalRequest: 'Main goal', instructions: [] };
  session.attempts = [{ id: 'main', taskId: 'task', generation: 1, role: 'main', stage: 'final', status: 'completed', startedAt: 'now', route: { agent: "codex", backend: "app-server" }, result: 'PERMITTED_MAIN', observations: [{ kind: 'answer', text: 'PERMITTED_OBSERVATION' }] },
    { id: 'scout', taskId: 'task', generation: 1, role: 'scout', stage: 'scout', status: 'completed', startedAt: 'now', route: { agent: "codex", backend: "app-server" }, result: 'PERMITTED_SCOUT', observations: [] },
    ...Array.from({ length: 15 }, (_, i) => ({ id: `side-${i}`, taskId: 'task', generation: 1, role: 'aside' as const, stage: 'side', status: 'completed' as const, startedAt: 'now', route: { agent: "codex", backend: "app-server" }, result: 'ASIDE_RESULT_MARKER', observations: [{ kind: 'answer' as const, text: 'ASIDE_OBSERVATION_MARKER' }] })),
    { id: 'verifier', taskId: 'task', generation: 1, role: 'verifier', stage: 'verify', status: 'completed', startedAt: 'now', route: { agent: "codex", backend: "app-server" }, result: 'VERIFIER_PRIVATE', observations: [] }];
  for (const request of [controlRequest('continue', session), assessmentRequest(session, 'main')]) {
    const json = JSON.stringify(request); expect(json).not.toContain('ASIDE_'); expect(json).not.toContain('VERIFIER_PRIVATE');
    expect(json).toContain('PERMITTED_MAIN'); expect(json).toContain('PERMITTED_SCOUT');
  }
  expect(controlRequest('continue', session).options.map(o => o.id)).not.toContain('adopt_side');
});
it('drops retired adoption choices from user routing overrides while ignoring legacy v1 routing-prompts.json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pace-retired-prompts-'));
  try {
    await writeFile(join(root, 'routing-prompts.json'), JSON.stringify({ ...structuredClone(DEFAULT_ROUTING_PROMPTS), version: 1, control: { ...DEFAULT_ROUTING_PROMPTS.control, question: 'legacy cost-minimizing override' } }));
    expect(loadRoutingPrompts(root).control.question).toBe(DEFAULT_ROUTING_PROMPTS.control.question);
    const prompts = structuredClone(DEFAULT_ROUTING_PROMPTS); (prompts.control.choices as Record<string, string>).adopt_side = 'old choice'; prompts.control.question = 'custom active question';
    await writeFile(join(root, 'routing-prompts.v2.json'), JSON.stringify(prompts)); const loaded = loadRoutingPrompts(root);
    expect(loaded.control.question).toBe('custom active question'); expect(loaded.control.choices).not.toHaveProperty('adopt_side');
  } finally { await rm(root, { recursive: true, force: true }); }
});
