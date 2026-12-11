import { expect, it } from 'vitest';
import { acpUsage } from '../src/integrations/acp-runner.js';
import { fixtureRunner, acpRoute } from './acp-fixture.js';
it('counts fresh, cache and thought tokens exactly once in pinned ACP usage', async () => {
  const result = await fixtureRunner().run('Continue', process.cwd(), acpRoute, 'saved', () => {});
  expect(result).toMatchObject({ usageComplete: true, usage: { input_tokens: 33, cached_input_tokens: 20, cache_write_input_tokens: 3, output_tokens: 8, reasoning_output_tokens: 5 }, context: { tokens: 33, windowTokens: 1000 } });
});
it('does not invent complete accounting from missing, negative or malformed ACP fields', () => {
  expect(acpUsage(undefined)).toBeUndefined();
  expect(acpUsage({ inputTokens: -1, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0 })).toBeUndefined();
  expect(acpUsage({ inputTokens: 10, outputTokens: 2 })).toBeUndefined();
});
