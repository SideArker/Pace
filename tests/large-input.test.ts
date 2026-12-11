import { expect, it } from 'vitest';
import type { RunnerMode } from '../src/core/agent.js';
import { newSession } from '../src/core/sessions.js';
import { retainedConversationPrompt } from '../src/core/orchestrator-helpers.js';
import { fixtureRunner, acpRoute } from './acp-fixture.js';
for (const mode of ['main', 'side', 'planning'] as RunnerMode[]) it(`preserves oversized ${mode} input across the real ACP process transport`, async () => {
  const session = newSession(process.cwd(), 'manual');
  session.turns = [{ prompt: 'Earlier', result: 'x'.repeat(1_048_576), at: 'earlier' }];
  const request = `Continue ${'y'.repeat(1_048_577)} END_MARKER`;
  const prompt = retainedConversationPrompt(request, session);
  const result = await fixtureRunner('echo', 10_000).run(prompt, process.cwd(), acpRoute, undefined, () => {}, undefined, mode);
  expect(JSON.parse(result.result).prompt[0].text).toBe(prompt);
  expect(prompt).toContain(request);
  expect(session.turns[0]!.result).toHaveLength(1_048_576);
});
