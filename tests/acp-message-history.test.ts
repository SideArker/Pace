import { messageHistoryAgent } from './fixtures/acp-message-agent.js';
import { expect, it } from 'vitest';
import { AcpRunner } from '../src/integrations/acp-runner.js';
import { createTranscriptActions } from '../src/components/app/transcript-actions.js';
import { PaceStore } from '../src/core/sessions.js';
import { TranscriptHistory } from '../src/components/transcript-history.js';
import type { Line } from '../src/components/Transcript.js';
import type { Progress } from '../src/core/agent.js';

it.each(['tool', 'message'] as const)('commits commentary before the next %s instead of pinning it below commands', async boundary => {
  let lines: Line[] = []; const history = new TranscriptHistory();
  const transcript = createTranscriptActions({
    store: new PaceStore('/tmp'), nextId: { current: 1 }, activeSessionId: { current: 'session' },
    sessionLines: { current: new Map() }, preSessionLines: { current: [] }, lastReasoningTokens: { current: new Map() },
    setLines: value => { lines = typeof value === 'function' ? value(lines) : value; }, setProcesses: () => {},
  });
  const events: Progress[] = [];
  const runner = new AcpRunner('codex', () => messageHistoryAgent(boundary), 3000, 3000);
  const result = await runner.run('Work', '/tmp', { agent: 'codex', backend: 'acp', model: 'test' }, undefined, event => {
    events.push(event);
    if (event.kind === 'message') {
      expect(event.completed).toBe(true);
      transcript.addFor('session', 'codex', event.text, { sourceId: event.id });
    }
    if (event.kind === 'activity' || (event.kind === 'message' && event.text === 'Final answer.')) {
      const state = history.update(lines);
      expect(state.history.flat().map(line => line.text)).toContain('Checking files.');
      expect(state.live.map(line => line.text)).not.toContain('Checking files.');
    }
    if (event.kind === 'activity') transcript.activityFor('session', event);
    history.update(lines);
  });
  expect(history.update(lines).history.flat().filter(line => line.role === 'codex').map(line => line.text)).toEqual(['Checking files.', 'Final answer.']);
  expect(result.result).toBe('Final answer.');
  expect(events.filter(event => event.kind === 'message' && event.completed).map(event => event.text)).toEqual(['Checking files.', 'Final answer.']);
});
