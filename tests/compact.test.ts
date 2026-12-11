import { expect, it } from 'vitest';
import { fixtureRunner, acpRoute } from './acp-fixture.js';
it('confirms native compaction only after an explicit completed lifecycle and retains usage', async () => {
  const result = await fixtureRunner().compact('saved-session', process.cwd(), acpRoute, () => {});
  expect(result).toMatchObject({ outcome: 'completed', threadId: 'saved-session', route: acpRoute, usageComplete: true, usage: { input_tokens: 33, cached_input_tokens: 20, cache_write_input_tokens: 3, output_tokens: 8, reasoning_output_tokens: 5 } });
});
it('does not report prompt completion alone as native compaction completion', async () => {
  expect(await fixtureRunner('no-compact').compact('saved', process.cwd(), acpRoute, () => {})).toMatchObject({ outcome: 'failed', error: 'ACP did not confirm compaction completion' });
});
it('cancels compaction without inventing usage or switching runtime', async () => {
  const controller = new AbortController();
  const result = await fixtureRunner('cancel').compact('saved', process.cwd(), acpRoute, event => { if (event.kind === 'message') controller.abort(); }, controller.signal);
  expect(result).toMatchObject({ outcome: 'cancelled', threadId: 'saved', route: acpRoute, usageComplete: false });
});
