import { expect, it } from 'vitest';
import { createCommandCompletion } from '../src/components/app/command-completion.js';
import type { AppState } from '../src/components/app/useAppState.js';
import type { createTranscriptActions } from '../src/components/app/transcript-actions.js';
import { newAcpState } from '../src/integrations/acp-state.js';

it('offers native commands with descriptions and hints, preserving Pace command ownership', () => {
  const snapshot = newAcpState();
  snapshot.commands = [{ name: 'agent-review', description: 'Native review', input: { hint: '<path>' } }, { name: 'new', description: 'Native collision' }];
  const state = { skills: [], shellMode: false, draft: '/agent-', selection: 0, session: { threadId: 'native', acpSessions: { native: snapshot } } } as unknown as AppState;
  const completion = createCommandCompletion({ state, transcript: {} as ReturnType<typeof createTranscriptActions>, rememberSession: () => {} });
  expect(completion.matches).toEqual(['/agent-review']);
  expect(completion.nativeCommands).toEqual(['/agent-review']);
  expect(completion.registeredCommands).toContain('/agent-review');
  expect(completion.commandDescriptionsWithSkills['/agent-review']).toBe('Native review');
  expect(completion.commandArgsWithSkills['/agent-review']).toBe('<path>');
  snapshot.commands = [];
  expect(createCommandCompletion({ state, transcript: {} as ReturnType<typeof createTranscriptActions>, rememberSession: () => {} }).nativeCommands).toEqual([]);
});
